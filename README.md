# Thumbnail Generation Service

Scans a (local or remote) file system for video files and generates thumbnail preview images
using ffmpeg.

## Requirements

- macOS or Linux (process signals, POSIX file semantics; tests use `/bin/sh` fake binaries)
- Node.js 22.23.4 (`nvm use` reads `.nvmrc`), and ffmpeg on `PATH` for local runs (the
  real-ffmpeg tests are skipped without it)
- Or only Docker: the image bundles Node and ffmpeg (see [Docker](#docker))

Packages install from the public npm registry (`.npmrc`), whatever the global npm config says.

## Scripts

| Command                 | Purpose                                     |
| ----------------------- | ------------------------------------------- |
| `npm run dev -- <args>` | Run the CLI from source (tsx)               |
| `npm run build`         | Compile to `dist/`; `npm start` runs it     |
| `npm test`              | Run tests once (vitest); `test:coverage`    |
| `npm run format`        | Format with Prettier (`format:check` in CI) |
| `npm run check`         | Typecheck + lint + format check + tests     |

## Project structure

```
src/
  domain/    pure types and rules (results, video filter, output paths, listed paths)
  ports/     interfaces to the outside world (file system, ffmpeg process, thumbnail store, logger)
  core/      scanner, symlink policy, worker pool, thumbnail generator (timeout / kill / retry)
  adapters/  Node fs, ffmpeg stand-in, local disk store (helpers/: fingerprint file, fs errors)
  app/       composition root, injectable infrastructure (local / provided), config, CLI
tests/
  fakes/       in-memory file system and store, controllable fake process, recording logger
  unit/        per-module tests
  integration/ pipeline against fakes; real adapters, composition root and CLI on a temp dir
```

## Usage

```bash
npm run dev -- --source ./videos --output ./thumbnails --concurrency 4
```

| Option                  | Default        | Meaning                                                 |
| ----------------------- | -------------- | ------------------------------------------------------- |
| `-s, --source <dir>`    | required       | Root directory to scan for videos                       |
| `-o, --output <dir>`    | required       | Root directory for thumbnails (mirrors the source tree) |
| `-c, --concurrency <n>` | CPU count      | Parallel ffmpeg processes (max `max(64, CPUs × 4)`)     |
| `--timeout-ms <ms>`     | `120000`       | Per-attempt timeout                                     |
| `--max-attempts <n>`    | `2`            | Attempts for retryable failures (1–10)                  |
| `--extensions <list>`   | common formats | Comma-separated video extensions, e.g. `mp4,mov,ts`     |
| `--ffmpeg-path <path>`  | `ffmpeg`       | ffmpeg binary for the local stand-in ¹                  |
| `--log-level <level>`   | `info`         | `debug`, `info`, `warn` or `error`                      |
| `-h, --help`            |                | Show help                                               |

¹ The provided `startThumbnailProcess` runs its own ffmpeg, so this is ignored there. The
[stand-in](#the-ffmpeg-stand-in-is-deliberately-minimal)'s frame time, size and limits are fixed.

Logs are structured JSON (pino) on stdout: a `thumbnail failed` entry per failed video and a
`thumbnail run finished` summary.

Ctrl+C, SIGTERM or SIGHUP stops gracefully: running ffmpeg processes are killed, temp files
removed and the summary printed. A second Ctrl+C exits immediately; a later run sweeps leftovers.

Exit codes: `0` all good, `1` some videos failed, `2` invalid arguments or fatal error,
`130` / `143` / `129` interrupted by SIGINT / SIGTERM / SIGHUP.

## Docker

The image bundles Node 22 with ffmpeg. It runs as a batch job: it scans `/data/videos`, writes
to `/data/thumbnails`, then exits with the codes above.

```bash
docker build -t thumbnail-gen .
docker run --rm \
  --read-only --network none --cap-drop ALL --security-opt no-new-privileges \
  --memory 2g --pids-limit 256 \
  -v "$PWD/videos:/data/videos:ro" \
  -v "$PWD/thumbnails:/data/thumbnails" \
  thumbnail-gen
# Passing any flag replaces the default --source/--output:
docker run --rm -v ... thumbnail-gen --source /data/videos --output /data/thumbnails -c 8
```

- Two stages: TypeScript compiles in the first; the runtime image holds only `dist`, production
  dependencies and ffmpeg. Node Alpine (~400 MB, vs ~925 MB on Debian `slim`) works because the
  runtime dependencies are pure JS.
- The base image is pinned to the `.nvmrc` version but not to a digest, so security patches and
  the latest Alpine ffmpeg are picked up on each build; the CI smoke test verifies each image.
- `tini` runs as PID 1: it forwards signals (`docker stop` → graceful stop, exit 143) and reaps
  abandoned ffmpeg processes. The container runs as the non-root `node` user (uid 1000), so the
  output directory must be writable by that uid.
- **Hardened flags** (above): ffmpeg parses untrusted input, so the container gets no network,
  no capabilities and a read-only root; only the output mount is written. `--memory` and
  `--pids-limit` stop a malformed file from exhausting the host; size memory for
  `concurrency` × one ffmpeg's worst case. With remote storage, `--network none` becomes an
  egress policy allowing only the storage endpoint.
- With Colima or Docker Desktop on macOS, only shared paths (default `$HOME`) can be mounted;
  any other path shows up empty and the run reports 0 processed.

## CI

`.github/workflows/ci.yml` runs on pushes to `main` and on pull requests:

- `check` installs ffmpeg (so the real-ffmpeg tests run), then `npm ci`, `npm run check` and
  `npm run build`.
- `docker` builds the image and runs a smoke test with the hardened flags: a 3-second test video
  must produce a thumbnail. This catches a missing ffmpeg, a broken entrypoint or a non-writable
  output.

Dependabot opens weekly update PRs for npm, GitHub Actions and the Docker base image. CD isn't
configured and the image is never pushed; in production CD would tag it with the commit SHA, push
it to a private registry and run it as a batch job (Kubernetes CronJob, Cloud Run Job).

## Design

```
scanVideos (async generator) ──pull──▶ runWithConcurrency (N workers) ──▶ processVideo ──▶ summary
  lazy DFS walk, video filter            bounded, backpressure             skip / generate / retry /
                                                                           commit or discard
```

- **Streaming scan.** The worker pool pulls the next video only when a worker is free, so found
  videos are never accumulated. A directory's entries are described `max(16, concurrency)` at a
  time, so remote latency doesn't starve the workers (see [Performance](#performance)).
- **Bounded, supervised processes.** At most `--concurrency` ffmpeg processes run at once. Each
  attempt has a timeout and is killed on timeout or shutdown. Results are typed (`succeeded` /
  `failed{reason}` / `cancelled`), never thrown, so a bad video cannot stop the run.
- **Retries only where they can help.** Spawn errors, timeouts whose process was killed and
  ffmpeg errors whose stderr shows a failure of the connection or storage (`Connection reset`,
  `Input/output error`, `Server returned 5XX`, ...; `src/domain/transient-read-error.ts`) are
  retried with capped exponential backoff and full jitter. A corrupt or unsupported video fails
  the same way again, so it is not.
- **Atomic, verified output.** ffmpeg writes into `<output>/.thumbnail-tmp/<runId>/`; the file is
  renamed into place on success and deleted on failure, so the output never holds partial files.
  ffmpeg exiting 0 without output fails as `no_output`. Temp dirs of crashed runs are swept on
  the next start.
- **Exact freshness check.** Each thumbnail is stored with the fingerprint (path + mtime + size)
  of its video, under `<output>/.thumbnail-fingerprints/`. A video is skipped only on an exact
  match, so re-runs are cheap and, unlike "thumbnail newer than video", a video replaced with an
  older file (`cp -p`, rsync) or clock skew can't fool it.
- **A stuck process can't block a worker.** If a killed process doesn't exit within 5 s (e.g.
  uninterruptible I/O on a network mount), it is abandoned, reported as a non-retried timeout and
  frees its worker. Once `concurrency` processes are abandoned, the run stops with
  `TooManyStuckProcessesError`.
- **Environment failures stop the run.** `max(10, concurrency)` videos in a row failing with
  `store_error` or `spawn_error` (disk full, too many open files) stop it with
  `RepeatedEnvironmentFailureError` instead of failing every remaining video. Per-video failures
  (corrupt file, `unstorable_name`) never do. A stopped run still logs `thumbnail run aborted`
  with the counts so far.
- **Fail fast, but cleanly.** If the scan or a handler throws, the remaining workers are
  signalled and their ffmpeg processes killed and awaited before the error surfaces.
- **Dependency injection everywhere.** Core functions take dependencies as the first argument;
  `src/app/compose.ts` is the only place that knows the concrete adapters.

### Plugging in the provided implementations

The task assumes a file system and `startThumbnailProcess` already exist in production. They plug
in without any change to `core/`:

```ts
const infrastructure = createProvidedInfrastructure({
  config,
  logger,
  provided: { fileSystem: productionFs, startThumbnailProcess },
});
const run = createThumbnailRun({ infrastructure, logger }, config);
await run(abortSignal);
```

- `startThumbnailProcess` matches our port exactly.
- The file system implements `IFileSystem` (`src/ports/file-system.ts`): the task's `listFiles` /
  `openFile` with the small changes listed under [Assumptions](#assumptions).
  `src/adapters/node-file-system.ts` implements it on POSIX in ~40 lines, which shows the
  interface meets the task's POSIX requirement.
- The CLI and Docker image use `createLocalInfrastructure` (Node fs, the ffmpeg stand-in).

### The ffmpeg stand-in is deliberately minimal

`src/adapters/ffmpeg-process.ts` (~100 lines) only lets the CLI, the image and the tests run
without the provided `startThumbnailProcess`; the reviewable work stays in `core/`.

- One process per video: `-ss 1` before `-i` (seek through the index, decode one frame), scaled
  to at most 320 px wide, `-update 1` so a `%` in a name is literal. These are fixed defaults,
  not flags: they configure the stand-in, not the service.
- `kill()` sends SIGKILL and releases the handle, so a stuck process can't keep the CLI alive.
- `-max_pixels` (8192 × 8192) rejects oversized frames from the stream header, before memory is allocated: a
  crafted 3 MB file declaring 16000 × 16000 made ffmpeg allocate ~800 MB without it.
- `ffmpeg -version` runs at startup, so a missing binary is one fatal error, not one per video.

A clip shorter than 1 s has no frame there and fails (`no_output` or `ffmpeg_error`) like any
per-video failure; capturing such clips is left to the provided implementation.

### Outcomes

Every video ends in exactly one outcome; failures carry a typed `reason`, logged as `failure`.

| Outcome / failure kind     | Meaning                                                   | Retried | Can stop the run         |
| -------------------------- | --------------------------------------------------------- | ------- | ------------------------ |
| `generated`                | Thumbnail written and committed                           | –       | –                        |
| `skipped`                  | Thumbnail exists for this exact video version             | –       | –                        |
| `cancelled`                | Shutdown (or the run stopped) while it was in progress    | –       | –                        |
| `ffmpeg_error`             | ffmpeg exited non-zero (corrupt / unsupported file)       | no ¹    | no                       |
| `no_output`                | ffmpeg exited 0 but wrote nothing                         | no      | no                       |
| `timeout` (process exited) | Exceeded `--timeout-ms`, process was killed               | yes     | no                       |
| `timeout` (process stuck)  | Exceeded `--timeout-ms`, process survived the kill        | no      | yes, `concurrency` stuck |
| `spawn_error`              | Process could not be started or waited on                 | yes     | yes, N in a row          |
| `store_error`              | Reading or writing the thumbnail store failed (e.g. disk) | no      | yes, N in a row          |
| `unstorable_name`          | The thumbnail's name can't be stored (e.g. too long)      | no      | no                       |

¹ Yes when stderr shows a network or storage error, e.g. remote storage dropping the connection.

### Assumptions

- The file system interface is the task's `listFiles` / `openFile`, with minimal changes:
  - **Async**: a remote file system can't be synchronous without blocking the event loop.
  - **`FileInfo` gains `mtimeMs` and `isSymbolicLink`** (the task's `FileInfo` ends with "etc.").
    Path + `mtimeMs` + `size` identify a version of a video.
  - **`listFiles` returns direct children**, so the scanner decides what to descend into.
  - **`openFile` returns metadata**, for a symlink the target's (like `stat`), so a linked
    video's fingerprint changes when the video changes.
  - **`realPath`** (POSIX `realpath`) is added, so the scanner can tell where a link points.
  - **Paths are POSIX-style**: a listed path is `<directory>/<name>`. A listed path that isn't
    (a remote key containing `..` or `/`) is logged and skipped.
- `startThumbnailProcess` reads the video through the path the file system returns (the task:
  it "can last a long time depending on the speed of the file system"), so videos are never
  copied. Where its output goes is our choice (the task leaves storage open): a temp path that
  `IThumbnailStore` commits.
- Symbolic links are followed (`src/core/link-policy.ts`), because whatever is linked into the
  source tree is expected to get thumbnails:
  - A link **out** of the tree is processed under the link's path, fingerprinted by the target:
    `videos/archive → /mnt/archive` gives `thumbs/archive/...`.
  - Anything whose real path is **inside** the tree but was reached some other way is skipped:
    the target is processed at its real path anyway, so every video gets one thumbnail and a
    link to a parent folder can't loop.
  - Folders outside the tree are remembered by real path and walked once.
  - Broken links and link loops (`ENOENT`, `ELOOP`) are logged and skipped.
- Videos are detected by extension. `ts` isn't a default (it collides with TypeScript; opt in
  with `--extensions`). macOS `._*` files and volume folders (`.Trashes`, `$RECYCLE.BIN`, ...)
  are skipped.
- Thumbnails mirror the source tree as `<name>.<ext>.jpg`, so `a.mp4` and `a.mov` don't collide.
  If two videos still map to one name (`A.mp4` / `a.mp4` on a case-insensitive disk), the
  fingerprint tells them apart and the second goes to `<name>.<ext>~<8-char hash>.jpg`.
- A source root that is missing, not a directory or cannot be listed is fatal (exit `2`);
  unreadable directories below it are logged and skipped.

## Performance

`-ss` before `-i` makes ffmpeg seek via the container index and decode one frame, so cost
depends on bytes read, not on video length; videos are never copied (remote storage needs range
reads). Measured on an Apple M3 Pro (5 performance + 6 efficiency cores, 36 GB), Node 22.23.4,
ffmpeg 8, December 2026; single runs, so read them as orders of magnitude.

**Core at scale** (real scanner, pool and pipeline; stateless fakes for I/O):

| Scenario                                      | Throughput                                              | Heap growth |
| --------------------------------------------- | ------------------------------------------------------- | ----------- |
| 1M videos, no I/O latency                     | ~200–250k videos/s                                      | ~13 MB      |
| 4k videos, 20 ms per listing page, 50 ms each | 155 / 310 / 615 / 1,217 videos/s at concurrency 8 to 64 | ~7 MB       |

Memory stays flat as the tree grows, and I/O-bound throughput scales almost linearly with
concurrency (~97% of linear).

**Scan speed by batch size** (2,000 videos; each file system call delayed to imitate remote
storage, best of 3):

| Batch          | 1 ms     | 5 ms    | 20 ms   | Local disk, 100k files |
| -------------- | -------- | ------- | ------- | ---------------------- |
| 1 (no batches) | 829/s    | 175/s   | 47/s    | 84k/s                  |
| 4              | 3,247/s  | 681/s   | 184/s   | 142k/s                 |
| 16             | 11,109/s | 2,370/s | 654/s   | 234k/s                 |
| 64             | 29,001/s | 6,069/s | 1,719/s | 236k/s                 |

With latency, speed ≈ batch / latency; on local disk it levels off at 16 (libuv's 4 threads).
64 workers at 50 ms per video need ~1,300 videos/s, so the batch grows with `--concurrency`.

**Real ffmpeg** (44 × 720p clips):

| Concurrency  | Videos/s | Speedup |
| ------------ | -------- | ------- |
| 1            | 19       | 1.0×    |
| 4            | 68       | 3.6×    |
| 11 (default) | 90       | 4.8×    |

CPU-bound: it levels off past the performance cores, since ffmpeg is multi-threaded. More
throughput means more machines, not more workers. A frame at 30 min of a 1 h video takes 46 ms,
the same as from a 10 s clip. Rerunning on 20k videos with thumbnails takes 0.8 s (all skipped).

### Scaling beyond one machine

- The scanner publishes jobs to a durable queue (SQS, Pub/Sub) and stateless workers run
  `processVideo`; only the composition root changes.
- Run workers close to the storage; only small thumbnails cross the network.
- Implement `IThumbnailStore` on object storage, with the fingerprint in object metadata, so
  `isUpToDate` is one `HeadObject`.
- For very large trees, scan top-level subtrees in parallel and persist scan progress.

## Known limitations

- Failed videos are retried on every run (no failure cache), and there is no report file.
- Two concurrent runs on one output root are unsupported: duplicate work, and interleaved
  commits can pair an old thumbnail with a new fingerprint.
- Links out of the source tree are always followed
- The ffmpeg version is not checked. ffmpeg 7+ closes holes such as a playlist renamed to
  `.mp4`; in production keeping it current is the provided `startThumbnailProcess`'s job.
- Thumbnails of deleted or renamed videos are never pruned.
- Roots are POSIX-style paths: a remote file system works with `/bucket/videos`, but a URL root
  (`s3://bucket/videos`) is mangled by `path.resolve` in the CLI config.
- In containers, `os.availableParallelism()` may report the host's cores: pass `--concurrency`.
- Windows isn't supported: the task targets POSIX. It would need a store adapter that rewrites
  names Windows forbids and retries files briefly locked by antivirus; the core stays the same.
- Every unreadable directory is a `warn`; scanning a macOS home folder logs hundreds of `EPERM`s.
