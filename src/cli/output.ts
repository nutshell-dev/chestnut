/**
 * @module L6.CLI.Output
 *
 * Minimal stdout/stderr port for CLI command handlers.
 * Production entry points omit `output` and default to `DEFAULT_CLI_OUTPUT`
 * (`process.stdout` / `process.stderr`).
 */

export interface CliOutputStream {
  write(chunk: string): boolean;
}

export interface CliStderrStream extends CliOutputStream {
  readonly isTTY?: boolean;
}

export interface CliOutput {
  readonly stdout: CliOutputStream;
  readonly stderr: CliStderrStream;
}

export const DEFAULT_CLI_OUTPUT: CliOutput = {
  stdout: process.stdout,
  stderr: process.stderr,
};
