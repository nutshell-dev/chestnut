/**
 * phase 1217 (r131 C fork) B.1 — ContractSystem.close() true disposable
 *
 * 反向 3 项:
 * (a) close() 后 _activeContractControllers Map size = 0
 * (b) close() 前 register 的 AbortController.signal.aborted === true after close()
 * (c) cache.clear() 集成 path 调用每 instance .close()（spy verify）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { makeAudit, makeMockAudit, waitForNextAuditEvent } from '../../helpers/audit.js';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ContractSystem } from '../../../src/core/contract/manager.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createToolRegistry } from '../../../src/foundation/tools/index.js';
import { makeContractYaml } from '../../helpers/contract-yaml.js';
import { CONTRACT_AUDIT_EVENTS } from '../../../src/core/contract/audit-events.js';

const { mockRunContractVerifier } = vi.hoisted(() => ({
  mockRunContractVerifier: vi.fn(),
}));

describe('phase 1217 (r131 C fork) B.1 — ContractSystem.close() true disposable', () => {
  let testDir: string;
  let clawDir: string;
  let manager: ContractSystem;
  let nodeFs: NoFsyncFileSystem;
  let emitter: EventEmitter;
  let events: Array<[string, ...(string | number)[]]>;

  beforeEach(async () => {
    testDir = path.join(
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      os.tmpdir(),
      `.test-contract-system-close-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
    );
    clawDir = path.join(testDir, 'claws', 'test-claw');
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
    await fs.mkdir(clawDir, { recursive: true });

    nodeFs = new NoFsyncFileSystem({ baseDir: clawDir });
    // phase 376: makeAudit 拿 emitter + events、test 用 waitForNextAuditEvent + events.find 替原 polling + spy
    const audit = makeAudit();
    const mockAudit = audit.audit;
    emitter = audit.emitter;
    events = audit.events;
    const mockLlm = { id: 'mock-llm' } as any;
    manager = new ContractSystem({
      clawDir,
      clawId: 'test-claw',
      fs: nodeFs,
      audit: mockAudit as any,
      llm: mockLlm,
      toolRegistry: createToolRegistry(),
      fsFactory: (dir: string) => new NoFsyncFileSystem({ baseDir: dir }),
      runContractVerifier: mockRunContractVerifier,
    clawsDir: '/tmp/test/claws',
    deliverCancellation: async () => {},
    notifyClaw: vi.fn(),});
    mockRunContractVerifier.mockReset();
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
    vi.restoreAllMocks();
  });

  // ───── 反向 (a): close() 后 _activeContractControllers Map size = 0 ─────
  it('close() 后 active verifier controller count = 0', async () => {
    const contractId = await manager.create(makeContractYaml({
      title: 'Test',
      goal: 'Test',
      subtasks: [{ id: 't1', description: 'T1' }],
      verification: [{ subtask_id: 't1', type: 'llm', prompt_file: 'verification/t1.prompt.txt' }],
    }));

    await fs.mkdir(path.join(clawDir, 'contract/active', contractId, 'verification'), { recursive: true });
    await fs.writeFile(
      path.join(clawDir, 'contract/active', contractId, 'verification', 't1.prompt.txt'),
      'Check: {{evidence}}',
    );

    // 挂起 verifier 以保留 controller 注册
    mockRunContractVerifier.mockImplementation(async (config: { signal?: AbortSignal }) => {
      return new Promise((_resolve, reject) => {
        config.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        }, { once: true });
      });
    });

    // phase 376: 订阅 VERIFIER_REGISTERED 之前触发 verification
    const verifierRegistered = waitForNextAuditEvent(emitter, CONTRACT_AUDIT_EVENTS.VERIFIER_REGISTERED);
    // 启动 verification，这会注册一个 AbortController
    (manager as any).runLLMVerification(
      'verification/t1.prompt.txt',
      path.join(clawDir, 'contract/active', contractId),
      contractId,
      't1',
      'T1',
      'evidence',
      [],
      '44444444-4444-4444-4444-444444444444',
    ).catch(() => { /* silent: shutdown */ });

    await verifierRegistered;

    await manager.close();

    expect(manager.getActiveVerifierCount()).toBe(0);
  });

  // ───── 反向 (b): close() 前 register 的 controller signal aborted === true ─────
  it('close() 后既有 controller signal.aborted === true', async () => {
    const contractId = await manager.create(makeContractYaml({
      title: 'Test',
      goal: 'Test',
      subtasks: [{ id: 't1', description: 'T1' }],
      verification: [{ subtask_id: 't1', type: 'llm', prompt_file: 'verification/t1.prompt.txt' }],
    }));

    await fs.mkdir(path.join(clawDir, 'contract/active', contractId, 'verification'), { recursive: true });
    await fs.writeFile(
      path.join(clawDir, 'contract/active', contractId, 'verification', 't1.prompt.txt'),
      'Check: {{evidence}}',
    );

    let capturedSignal: AbortSignal | undefined;
    mockRunContractVerifier.mockImplementation(async (config: { signal?: AbortSignal }) => {
      capturedSignal = config.signal;
      return new Promise((_resolve, reject) => {
        config.signal?.addEventListener('abort', () => {
          reject(new Error('aborted'));
        }, { once: true });
      });
    });

    // phase 376: 订阅 VERIFIER_REGISTERED 之前触发 verification
    const verifierRegistered = waitForNextAuditEvent(emitter, CONTRACT_AUDIT_EVENTS.VERIFIER_REGISTERED);
    (manager as any).runLLMVerification(
      'verification/t1.prompt.txt',
      path.join(clawDir, 'contract/active', contractId),
      contractId,
      't1',
      'T1',
      'evidence',
      [],
      '44444444-4444-4444-4444-444444444444',
    ).catch(() => { /* silent: shutdown */ });

    await verifierRegistered;

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal!.aborted).toBe(false);

    await manager.close();

    expect(capturedSignal!.aborted).toBe(true);
  });

  // ───── 反向 (c): cache.clear() 集成 path 调用每 instance .close() ─────
  it('disposeContractSystems 遍历调用每个 ContractSystem.close()', async () => {
    const cache = new Map<string, ContractSystem>();
    const closeSpy = vi.fn();

    // 创建两个 mock ContractSystem（只 spy close）
    const cs1 = manager;
    const cs2 = new ContractSystem({
      clawDir,
      clawId: 'test-claw-2',
      fs: nodeFs,
      audit: makeMockAudit() as any,
      toolRegistry: createToolRegistry(),
      fsFactory: (dir: string) => new NoFsyncFileSystem({ baseDir: dir }),
      runContractVerifier: mockRunContractVerifier,
    clawsDir: '/tmp/test/claws',
    deliverCancellation: async () => {},
    notifyClaw: vi.fn(),});

    // 用 vi.spyOn 包装 close
    const spy1 = vi.spyOn(cs1, 'close').mockImplementation(async () => ({ alreadyClosed: false, failures: [] }));
    const spy2 = vi.spyOn(cs2, 'close').mockImplementation(async () => ({ alreadyClosed: false, failures: [] }));

    cache.set('claw-1', cs1);
    cache.set('claw-2', cs2);

    // 模拟 assemble.ts disposeContractSystems lambda 行为
    for (const cs of cache.values()) {
      await cs.close();
    }
    cache.clear();

    expect(spy1).toHaveBeenCalledTimes(1);
    expect(spy2).toHaveBeenCalledTimes(1);

    spy1.mockRestore();
    spy2.mockRestore();
  });

  // ───── audit emit CONTRACT_SYSTEM_CLOSED ─────
  it('close() 触发 CONTRACT_SYSTEM_CLOSED audit event', async () => {
    await manager.close();

    const closeEvent = events.find(e => e[0] === CONTRACT_AUDIT_EVENTS.CONTRACT_SYSTEM_CLOSED);
    expect(closeEvent).toBeDefined();
    expect(closeEvent![1]).toEqual(expect.stringContaining('clawId='));
  });

  // ───── phase 687 (audit T2.4): _closed 幂等 guard、防 duplicate CONTRACT_SYSTEM_CLOSED audit emit ─────
  it('close() 二次调用幂等、CONTRACT_SYSTEM_CLOSED audit 只 emit 一次', async () => {
    await manager.close();
    await manager.close();

    const closeEvents = events.filter(e => e[0] === CONTRACT_AUDIT_EVENTS.CONTRACT_SYSTEM_CLOSED);
    expect(closeEvents.length).toBe(1);
  });
});


// ───── phase 1860 (RT-D5)：close() typed ContractCloseOutcome、失败证据不吞 ─────
describe('phase 1860 (RT-D5) — close() returns typed ContractCloseOutcome', () => {
  let testDir: string;
  let clawDir: string;
  let manager: ContractSystem;
  let events: Array<[string, ...(string | number)[]]>;

  beforeEach(async () => {
    testDir = path.join(
      // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
      os.tmpdir(),
      `.test-contract-close-outcome-${process.pid}-${Math.random().toString(36).slice(2, 10)}`,
    );
    clawDir = path.join(testDir, 'claws', 'test-claw');
    await fs.mkdir(clawDir, { recursive: true });
    const audit = makeAudit();
    events = audit.events;
    manager = new ContractSystem({
      clawDir,
      clawId: 'test-claw',
      fs: new NoFsyncFileSystem({ baseDir: clawDir }),
      audit: audit.audit as any,
      llm: { id: 'mock-llm' } as any,
      toolRegistry: createToolRegistry(),
      fsFactory: (dir: string) => new NoFsyncFileSystem({ baseDir: dir }),
      clawsDir: '/tmp/test/claws',
      deliverCancellation: async () => {},
      notifyClaw: vi.fn(),
    });
  });

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
    vi.restoreAllMocks();
  });

  it('正常路径返回 alreadyClosed=false 且 failures 为空', async () => {
    const outcome = await manager.close();
    expect(outcome.alreadyClosed).toBe(false);
    expect(outcome.failures).toEqual([]);
  });

  it('auditor close 失败 → failures 承载证据（不吞、不阻 dispose）', async () => {
    // phase 1872 Step F: auditor 构造参数一次固定（attachAuditor setter 退役）——
    // 该用例需带失败 auditor 的 manager，按 beforeEach 同参就地构造。
    const managerWithFailingAuditor = new ContractSystem({
      clawDir,
      clawId: 'test-claw',
      fs: new NoFsyncFileSystem({ baseDir: clawDir }),
      audit: makeAudit().audit as any,
      llm: { id: 'mock-llm' } as any,
      toolRegistry: createToolRegistry(),
      fsFactory: (dir: string) => new NoFsyncFileSystem({ baseDir: dir }),
      clawsDir: '/tmp/test/claws',
      deliverCancellation: async () => {},
      notifyClaw: vi.fn(),
      auditor: { close: vi.fn().mockRejectedValue(new Error('auditor boom')) } as any,
    });
    const outcome = await managerWithFailingAuditor.close();
    expect(outcome.alreadyClosed).toBe(false);
    expect(outcome.failures).toHaveLength(1);
    expect(outcome.failures[0]).toContain('auditor boom');
  });

  it('abort 失败 + termination rejection → 两类证据均进 outcome', async () => {
    const failingController = {
      abort: () => { throw new Error('abort boom'); },
    } as unknown as AbortController;
    const rejecting = Promise.reject(new Error('termination boom'));
    // 预挂 catch：close 内 allSettled 亦消费，但 rejection 产生与 allSettled 挂勾之间存在 microtask 窗口。
    rejecting.catch(() => { /* consumed by close() allSettled as well */ });
    (manager as any)._activeContractControllers.set(
      'c1',
      new Set([{ controller: failingController, promise: rejecting }]),
    );

    const outcome = await manager.close();
    expect(outcome.failures.some((f) => f.includes('abort boom'))).toBe(true);
    expect(outcome.failures.some((f) => f.includes('termination boom'))).toBe(true);
    // 失败证据不阻 dispose 语义：controllers 仍清空。
    expect((manager as any)._activeContractControllers.size).toBe(0);
  });

  it('并发 close join 同一次进行中的关闭，结束后的重复观察保留 failures', async () => {
    let releaseAuditor!: () => void;
    const auditorClose = vi.fn(() => new Promise<void>(resolve => {
      releaseAuditor = resolve;
    }));
    (manager as any).auditor = { close: auditorClose };

    const firstPromise = manager.close();
    const joinedPromise = manager.close();
    let joinedSettled = false;
    joinedPromise.then(() => { joinedSettled = true; });
    await Promise.resolve();
    expect(joinedSettled).toBe(false);
    expect(auditorClose).toHaveBeenCalledTimes(1);

    releaseAuditor();
    const [first, joined] = await Promise.all([firstPromise, joinedPromise]);
    expect(first.alreadyClosed).toBe(false);
    expect(joined).toEqual(first);
    expect(events.filter(e => e[0] === CONTRACT_AUDIT_EVENTS.CONTRACT_SYSTEM_CLOSED)).toHaveLength(1);

    const repeated = await manager.close();
    expect(repeated).toEqual({ alreadyClosed: true, failures: [] });
  });

  it('首次关闭 failures 在并发 join 与完成后重复调用中均不丢失', async () => {
    let rejectAuditor!: (error: Error) => void;
    (manager as any).auditor = {
      close: vi.fn(() => new Promise<void>((_resolve, reject) => {
        rejectAuditor = reject;
      })),
    };
    const firstPromise = manager.close();
    const joinedPromise = manager.close();
    rejectAuditor(new Error('auditor retained boom'));
    const [first, joined] = await Promise.all([firstPromise, joinedPromise]);
    expect(first.failures[0]).toContain('auditor retained boom');
    expect(joined.failures).toEqual(first.failures);

    const repeated = await manager.close();
    expect(repeated.alreadyClosed).toBe(true);
    expect(repeated.failures).toEqual(first.failures);
    expect(repeated.failures).not.toBe(first.failures);
  });

  it('幂等二次调用返回 alreadyClosed=true、failures 为空', async () => {
    const first = await manager.close();
    expect(first.alreadyClosed).toBe(false);
    const second = await manager.close();
    expect(second.alreadyClosed).toBe(true);
    expect(second.failures).toEqual([]);
  });
});
