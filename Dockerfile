# syntax=docker/dockerfile:1

# Build stage: compile TypeScript, then drop dev dependencies.
# Exact Node version, kept in sync with .nvmrc; no digest, so a re-published tag (Alpine
# security patches) is picked up on the next build. Dependabot proposes new Node versions.
FROM node:22.23.4-alpine AS build
WORKDIR /app
# .npmrc pins the public npm registry, independent of any host/global npm config
COPY package.json package-lock.json .npmrc ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Runtime stage: Node + ffmpeg, no sources or dev tooling.
FROM node:22.23.4-alpine
# tini runs as PID 1: forwards SIGTERM/SIGINT to Node and reaps exited child processes,
# including ffmpeg processes the service had to abandon after a kill.
RUN apk add --no-cache ffmpeg tini
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# non-root, so thumbnails on the mounted output aren't owned by root
USER node
ENTRYPOINT ["/sbin/tini", "--", "node", "dist/app/cli.js"]
# Mount videos read-only at /data/videos and a writable directory at /data/thumbnails.
CMD ["--source", "/data/videos", "--output", "/data/thumbnails"]
