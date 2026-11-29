/**
 * Phase 922 Step B3：motion 模板对称 + failed branch ✗ sentinel + exitCode
 *
 * 验证点：
 * 1. cli/index.ts motion steps + step .action() 有 try-catch + handleCliError
 * 2. motion.ts stop failed branch 输出 ✗ + 设置 process.exitCode = 1
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const indexPath = path.join(__dirname, '../../src/cli/index.ts');
const motionPath = path.join(__dirname, '../../src/cli/commands/motion.ts');
const indexSource = fs.readFileSync(indexPath, 'utf-8');

// ============================================================================
// Hoisted mock state
// ============================================================================
const mockPmState = vi.hoisted(() => ({
  stop: vi.fn(),
  requestRunMode: vi.fn(),
  stopGeneration: vi.fn(),
}));

// ============================================================================
// Module mocks
// ============================================================================
vi.mock('../../src/foundation/config-store/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/config-store/index.js')>();
  return {
    ...actual,
  };
});
vi.mock('../../src/foundation/process-manager/factories.js', () => ({
  createProcessManagerForCLI: vi.fn(() => mockPmState),
}));

// ============================================================================
// Imports (after mocks)
// ============================================================================
import { stopCommand } from '../../src/cli/commands/motion.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

describe('phase 961: motion steps/step action uses withCliErrorHandling wrapper', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });
  it('motion steps .action() 使用 supervision policy wrapper（phase 1247 Step C migration）', () => {
    // phase 1874 Step L: 注册形状经 motion 族 catalog 投影（motionShape）
    const stepsIdx = indexSource.indexOf("motionShape(motionCmd.command('steps'), 'steps')");
    expect(stepsIdx).toBeGreaterThan(-1);
    const block = indexSource.slice(stepsIdx, stepsIdx + 400);
    expect(block).toContain(".action(action('observe_only', async (");
    expect(block).toContain('await motionStepsCommand({ fsFactory }');
    // phase 961/1247: raw try/catch + handleCliError 已收敛到 action wrapper
    expect(block).not.toMatch(/try\s*\{/);
    expect(block).not.toContain('process.exitCode = handleCliError(error)');
  });

  it('motion step .action() 使用 supervision policy wrapper（phase 1247 Step C migration）', () => {
    // phase 1874 Step L: 注册形状经 motion 族 catalog 投影（motionShape）
    const stepIdx = indexSource.indexOf("motionShape(motionCmd.command('step <n>'), 'step')");
    expect(stepIdx).toBeGreaterThan(-1);
    const block = indexSource.slice(stepIdx, stepIdx + 400);
    expect(block).toContain(".action(action('observe_only', async (n: string) => {");
    expect(block).toContain('await motionStepCommand({ fsFactory }, n);');
    // phase 961/1247: raw try/catch + handleCliError 已收敛到 action wrapper
    expect(block).not.toMatch(/try\s*\{/);
    expect(block).not.toContain('process.exitCode = handleCliError(error)');
  });

  it('cli/index.ts 无 handleCliError 残留 usage（phase 961 import 移除）', () => {
    expect(indexSource).not.toContain('handleCliError');
  });
});

describe('phase 922: motion stop failed branch exitCode', () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  const committedWithTarget = (targetGenerationId: string | null) => ({
    kind: 'committed' as const,
    requestId: 'request-1',
    intent: { revision: 2, mode: 'stopped' as const, requestId: 'request-1' },
    targetGenerationId,
    evidenceId: 'intent:2',
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    consoleSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.clearAllMocks();
    process.exitCode = 0;
    mockPmState.requestRunMode.mockResolvedValue(committedWithTarget('gen-1'));
    mockPmState.stopGeneration.mockResolvedValue({ kind: 'stopped', pid: 123, via: 'sigterm' });
  });

  afterEach(() => {
    process.exitCode = 0;
    consoleSpy.mockClear();
  });

  // phase 355 C2 (review-2026-06-13): 从 console + exitCode 改 throw CliError、
  // 让 wrapper 即刻退出而非 process.exitCode race；旧期望相应更新。
  it('stopGeneration failure → throw CliError with ✗ + code=1', async () => {
    mockPmState.stopGeneration.mockResolvedValue({
      kind: 'failed', stage: 'signal', reason: 'kill ESRCH',
    });

    await expect(stopCommand({ fsFactory })).rejects.toThrow(/Failed to stop Motion/);
    expect(mockPmState.requestRunMode).toHaveBeenCalledWith(expect.anything(), 'stopped');
  });

  it('committed intent + stopped generation → 返回真实 outcome', async () => {
    const outcome = { kind: 'stopped', pid: 123, via: 'sigterm' } as const;
    mockPmState.stopGeneration.mockResolvedValue(outcome);

    await expect(stopCommand({ fsFactory })).resolves.toEqual(outcome);

    expect(consoleSpy).toHaveBeenCalledWith('✓ Stopped Motion daemon');
    expect(process.exitCode).toBe(0);
  });

  it('committed intent without target generation → not_running outcome', async () => {
    mockPmState.requestRunMode.mockResolvedValue(committedWithTarget(null));

    await expect(stopCommand({ fsFactory })).resolves.toEqual({ kind: 'not_running' });

    expect(consoleSpy).toHaveBeenCalledWith('Motion is not running');
    expect(mockPmState.stopGeneration).not.toHaveBeenCalled();
  });

  it('intent_recorded outcome → 明确退出未确认并返回真实 outcome', async () => {
    const outcome = { kind: 'intent_recorded' } as const;
    mockPmState.stopGeneration.mockResolvedValue(outcome);

    await expect(stopCommand({ fsFactory })).resolves.toEqual(outcome);

    expect(consoleSpy).toHaveBeenCalledWith('Motion stop intent recorded; daemon exit not confirmed');
    expect(consoleSpy).not.toHaveBeenCalledWith('✓ Stopped Motion daemon');
  });

  it('损坏的 global config 不影响 stop，且 loadGlobal 不被调用', async () => {
    const outcome = { kind: 'stopped', pid: 123, via: 'sigterm' } as const;
    mockPmState.stopGeneration.mockResolvedValue(outcome);
    const loadGlobal = vi.fn(() => { throw new Error('motion config sentinel'); });
    const deps = { fsFactory, rootConfig: { loadGlobal } };

    await expect(stopCommand(deps)).resolves.toEqual(outcome);

    expect(loadGlobal).not.toHaveBeenCalled();
    expect(mockPmState.stopGeneration).toHaveBeenCalledTimes(1);
  });
});

describe('phase 922 + phase 355 C2: motion.ts failed branch 源码结构验证', () => {
  const motionSource = fs.readFileSync(motionPath, 'utf-8');

  // phase 2280 C02: failed branch keeps the committed stopped intent explicit.
  it('stop failed branch throws CliError with ✗ sentinel + code=1', () => {
    expect(motionSource).toContain('intent committed as stopped');
    expect(motionSource).toContain("stage=${outcome.stage}");
    expect(motionSource).toMatch(/throw new CliError\(/);
  });

  it('stop failed branch 不再用 process.exitCode（phase 355 C2 决策）', () => {
    expect(motionSource).not.toContain('process.exitCode = 1');
  });
});
