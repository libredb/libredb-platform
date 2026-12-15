import type { ExitCode } from "../cli/exit-codes";

/**
 * A run the configuration or the installation's history refuses, which a retry cannot fix. It carries the installer's
 * exit code, on which the chart's jobs fail at once instead of retrying (podFailurePolicy).
 */
export class RefusedError extends Error {
  readonly exitCode: ExitCode;

  constructor(message: string, exitCode: ExitCode) {
    super(message);
    this.name = "RefusedError";
    this.exitCode = exitCode;
  }
}
