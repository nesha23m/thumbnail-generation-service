/** Handle to an external ffmpeg process, as defined by the task spec. */
export interface IProcess {
  kill(): void;
  /** Resolves with the exit status code once the process finishes. */
  waitForCompletion(): Promise<number>;
  /** stderr output; only meaningful after completion. */
  getStderr(): string;
}

export type StartThumbnailProcess = (videoPath: string, outputPath: string) => IProcess;
