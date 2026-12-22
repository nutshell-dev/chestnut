import type { CliOutput } from '../../src/cli/output.js';

export interface BufferedCliOutput {
  readonly output: CliOutput;
  readonly stdoutChunks: string[];
  readonly stderrChunks: string[];
  stdoutText(): string;
  stderrText(): string;
  clear(): void;
}

export function createBufferedCliOutput(options?: { stderrIsTTY?: boolean }): BufferedCliOutput {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const output: CliOutput = {
    stdout: {
      write(chunk: string): boolean {
        stdoutChunks.push(chunk);
        return true;
      },
    },
    stderr: {
      ...(options?.stderrIsTTY !== undefined ? { isTTY: options.stderrIsTTY } : {}),
      write(chunk: string): boolean {
        stderrChunks.push(chunk);
        return true;
      },
    },
  };
  return {
    output,
    stdoutChunks,
    stderrChunks,
    stdoutText: () => stdoutChunks.join(''),
    stderrText: () => stderrChunks.join(''),
    clear: () => {
      stdoutChunks.length = 0;
      stderrChunks.length = 0;
    },
  };
}
