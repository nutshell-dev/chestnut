import { statSync } from 'node:fs';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

// Preserve the observed 1 MiB synchronous-process buffer budget.
const GREP_MAX_BUFFER_BYTES = 1024 * 1024;

export type SourceGrepResult = Pick<SpawnSyncReturns<string>,
  'status' | 'signal' | 'stdout' | 'stderr' | 'error'>;
export type SourceGrepRunner = (args: readonly string[]) => SourceGrepResult;

export function grepTypeScript(
  pattern: string,
  roots: readonly string[],
  run: SourceGrepRunner = args => spawnSync('grep', args, {
    encoding: 'utf8',
    maxBuffer: GREP_MAX_BUFFER_BYTES,
  }),
): string[] {
  if (roots.length === 0 || roots.some(root => root.length === 0)) {
    throw new Error('source grep requires non-empty roots');
  }

  const checkRoot = (root: string) => {
    const stat = statSync(root);
    if (!stat.isDirectory()) {
      throw new Error(`source grep root must be a directory: ${root}`);
    }
    return { dev: stat.dev, ino: stat.ino };
  };

  const identities = roots.map(checkRoot);
  const args = ['-r', '-n', '-H', '-E', '--include=*.ts', '--', pattern, ...roots];
  const result = run(args);
  let rootError: unknown;
  try {
    for (let index = 0; index < roots.length; index += 1) {
      const current = checkRoot(roots[index]);
      if (current.dev !== identities[index].dev || current.ino !== identities[index].ino) {
        throw new Error(`source grep root changed during scan: ${roots[index]}`);
      }
    }
  } catch (error) {
    rootError = error;
  }

  const ok = result.error === undefined && rootError === undefined &&
    result.signal === null && result.stderr === '';
  if (ok && result.status === 0 && result.stdout !== '') {
    return result.stdout.trim().split('\n');
  }
  if (ok && result.status === 1 && result.stdout === '') return [];

  const error = new Error(
    `Source grep incomplete: status=${result.status}, signal=${result.signal}; ${result.stderr}`,
    { cause: result.error ?? rootError },
  );
  Object.assign(error, {
    args,
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    rootError,
  });
  throw error;
}
