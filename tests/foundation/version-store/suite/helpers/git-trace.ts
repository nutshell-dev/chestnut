import { execFileSync } from 'node:child_process';
import { exec as realExec } from '../../../../../src/foundation/process-exec/index.js';

const REAL_EXEC = realExec;

export const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' };

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

/** 仅限非耐久测试夹具侧使用：关闭 Git 物理刷盘以加速造数与清理。 */
export function gitNoFsync(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.fsync=none', ...args], {
    cwd,
    env: GIT_ENV,
    encoding: 'utf8',
  }).trim();
}

/** 批量删除指定前缀下的全部 refs（单次 update-ref --stdin 替代 N 次串行 spawn）。 */
export function deleteRefsBatch(cwd: string, prefix: string): void {
  const refs = git(cwd, 'for-each-ref', '--format=%(refname)', prefix)
    .split('\n')
    .filter(Boolean);
  if (refs.length === 0) return;
  const input = `${refs.map(ref => `delete ${ref}`).join('\n')}\n`;
  execFileSync('git', ['-c', 'core.fsync=none', 'update-ref', '--stdin'], {
    cwd,
    env: GIT_ENV,
    input,
    encoding: 'utf8',
  });
}

export interface GitCall {
  args: readonly string[];
  stdout?: string;
  stderr?: string;
  error?: unknown;
}

/** Trace real process execution without merging stdout and stderr. */
export function traceGit(): {
  execute: typeof realExec;
  calls: GitCall[];
  hits: (predicate: (args: readonly string[]) => boolean) => number;
} {
  const calls: GitCall[] = [];
  const execute = (async (file: string, args: string[], options: unknown) => {
    const call: GitCall = { args: [...args] };
    if (file === 'git') calls.push(call);
    try {
      const result = await REAL_EXEC(file as 'git', args, options as never);
      call.stdout = result.stdout;
      call.stderr = result.stderr;
      return result;
    } catch (error) {
      call.error = error;
      throw error;
    }
  }) as typeof realExec;
  return {
    execute,
    calls,
    hits: predicate => calls.filter(call => predicate(call.args)).length,
  };
}
