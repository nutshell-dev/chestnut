import type { exec as ProcessExec } from '../../src/foundation/process-exec/index.js';

/**
 * L6 Test 底层重操作轻量替代原语：面向外部 `git` 进程关闭物理硬件刷盘。
 *
 * 仅识别并替换前置标准 Git 全局配置项 `-c core.fsync=...` / `-c core.fsyncMethod=...`
 * 为 `-c core.fsync=none`，绝不解析任何 Git 子命令或模拟 Git 行为。
 * 严禁用于集成测试或专门验证 Git 耐久/写策略的测试。
 */
export function stripGitFsyncArgs(args: readonly string[]): string[] {
  let index = 0;
  let stripped = false;
  while (index < args.length) {
    if (
      args[index] === '-c' &&
      index + 1 < args.length &&
      (args[index + 1]!.startsWith('core.fsync=') || args[index + 1]!.startsWith('core.fsyncMethod='))
    ) {
      stripped = true;
      index += 2;
      continue;
    }
    break;
  }
  if (!stripped) return [...args];
  return ['-c', 'core.fsync=none', ...args.slice(index)];
}

export function wrapNoFsyncGitExec(baseExec: typeof ProcessExec): typeof ProcessExec {
  return ((file: string, args: string[], options: Parameters<typeof ProcessExec>[2]) => {
    if (file !== 'git') return baseExec(file, args, options);
    return baseExec(file, stripGitFsyncArgs(args), options);
  }) as typeof ProcessExec;
}
