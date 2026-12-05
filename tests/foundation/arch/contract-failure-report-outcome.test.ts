/** Phase 1803/1840: 保留恢复链与失败报告端口解耦的源码边界；旧本地类型夹具按Phase2311分步退役。 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';



const recoverySource = readFileSync(
  new URL('../../../src/core/event-loop/execution-recovery.ts', import.meta.url),
  'utf8',
);
const eventLoopTypesSource = readFileSync(
  new URL('../../../src/core/event-loop/types.ts', import.meta.url),
  'utf8',
);
const runtimeAssemblySource = readFileSync(
  new URL('../../../src/assembly/runtime-assembly.ts', import.meta.url),
  'utf8',
);
const eventLoopBarrelSource = readFileSync(
  new URL('../../../src/core/event-loop/index.ts', import.meta.url),
  'utf8',
);

describe('phase 1803/1840: owner 失败协议与提醒链解耦（CT-D3）', () => {






  it('Phase 1840: 恢复链/装配无 failureSink 属性，controller 无失败报告调用', () => {
    // 提醒链失败端口退役的源码级负向断言（不断言 ContractSystem 全局
    // failActiveForExecutor 零命中——其他真实失败源保留）。
    for (const [name, source] of [
      ['execution-recovery.ts', recoverySource],
      ['event-loop types.ts', eventLoopTypesSource],
      ['runtime-assembly.ts', runtimeAssemblySource],
    ] as const) {
      expect(source, name).not.toMatch(/\bfailureSink\s*:/);
    }
    expect(recoverySource).not.toContain('failureSink.report');
  });

  it('Phase 1840: EventLoop barrel 不再导出恢复链失败类型', () => {
    expect(eventLoopBarrelSource).not.toMatch(/ExecutionRecoveryFailureSink/);
    expect(eventLoopBarrelSource).not.toMatch(/ExecutionRecoveryReportOutcome/);
    expect(eventLoopBarrelSource).not.toMatch(/MAX_EXECUTION_RECOVERY_ATTEMPTS/);
  });
});
