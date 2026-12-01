import { makeTestAgentAccess, makeTestPermissionChecker } from '../helpers/agent-access.js';
/**
 * Phase 1808 Step B (MEMORY-CONTRACT-BRIDGE-DISPOSE-FAILURE-SILENT):
 * bridge 缓存 ContractSystem close typed outcome 专测。
 *
 * phase 1807 后 close 所有权上移装配层（motion-addons disposeContractSystems），
 * 本专测锁定新 owner 行为：`closeBridgeContractSystems` 返回 exhaustive
 * `ContractBridgeDisposeResult`（complete | partial_failure{failures}），
 * 每个失败携带 clawId identity 与原始 error 的 formatErr 投影；
 * 单个失败不阻其他 close；失败归因按 cache identity 而非 settle 顺序；
 * 下游 caller（disassemble Step 0）对 partial_failure 写
 * DISASSEMBLE_STEP_FAILED audit（逐条 clawId:error），complete 不写。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  closeBridgeContractSystems,
  type ContractBridgeDisposeResult,
  type ContractBridgeCloseable,
} from '../../src/assembly/contract-bridge-dispose.js';
import { createDisassemblySession } from '../../src/assembly/disassemble.js';
import { ASSEMBLY_AUDIT_EVENTS } from '../../src/assembly/audit-events.js';
import type { Runtime } from '../../src/core/runtime/index.js';
import type { StreamWriter } from '../../src/foundation/stream/index.js';
import type { AuditLog } from '../../src/foundation/audit/index.js';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { ContractSystem } from '../../src/core/contract/manager.js';
import { CONTRACT_AUDIT_EVENTS } from '../../src/core/contract/audit-events.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createToolRegistry } from '../../src/foundation/tools/index.js';
import {
  createContractSystemCacheLifecycle,
  type CacheCloseCompletion,
  type CacheCloseRequestPort,
} from '../../src/assembly/contract-system-cache-lifecycle.js';
import type {
  LLMCallOptions,
  LLMOrchestrator,
  LLMStreamChunk,
} from '../../src/foundation/llm-orchestrator/index.js';
import { makeAudit, waitForNextAuditEvent } from '../helpers/audit.js';
import { makeContractYaml } from '../helpers/contract-yaml.js';
import { makeExecContext } from '../helpers/exec-context.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

type CloseOutcome = Awaited<ReturnType<ContractBridgeCloseable['close']>>;

function closeable(close: () => Promise<CloseOutcome>) {
  return { close: vi.fn(close) };
}

function deferred<T = CloseOutcome>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** caller 侧穷尽 reducer：新增 kind 时 never 检查编译失败。 */
function reduceResult(result: ContractBridgeDisposeResult): string {
  switch (result.kind) {
    case 'complete':
      return 'all-closed';
    case 'partial_failure':
      return `failed:${result.failures.map(f => `${f.clawId}=${f.error}`).join(',')}`;
    default: {
      const exhaustive: never = result;
      throw new Error(`unhandled result kind: ${JSON.stringify(exhaustive)}`);
    }
  }
}

describe('phase 1808: closeBridgeContractSystems typed outcome', () => {
  it('全部 close 成功 → {kind:complete}，每个条目 close 恰一次', async () => {
    const entries = [
      { clawId: 'claw-a', cs: closeable(async () => ({ failures: [] })) },
      { clawId: 'claw-b', cs: closeable(async () => ({ failures: [] })) },
    ];
    const result = await closeBridgeContractSystems(entries);
    expect(result).toEqual({ kind: 'complete' });
    expect(entries[0].cs.close).toHaveBeenCalledTimes(1);
    expect(entries[1].cs.close).toHaveBeenCalledTimes(1);
    expect(reduceResult(result)).toBe('all-closed');
  });

  it('单个 close rejected → partial_failure 携带 clawId 与原始 error', async () => {
    const result = await closeBridgeContractSystems([
      { clawId: 'claw-a', cs: closeable(async () => ({ failures: [] })) },
      { clawId: 'claw-b', cs: closeable(async () => { throw new Error('disk gone'); }) },
    ]);
    expect(result).toEqual({
      kind: 'partial_failure',
      failures: [{ clawId: 'claw-b', error: 'disk gone' }],
    });
    expect(reduceResult(result)).toBe('failed:claw-b=disk gone');
  });

  it('mixed：一个失败不阻其他 close，failures 只含 rejected 项', async () => {
    const entries = [
      { clawId: 'claw-a', cs: closeable(async () => ({ failures: [] })) },
      { clawId: 'claw-b', cs: closeable(async () => { throw new Error('lock busy'); }) },
      { clawId: 'claw-c', cs: closeable(async () => ({ failures: [] })) },
    ];
    const result = await closeBridgeContractSystems(entries);
    expect(entries.every(e => e.cs.close.mock.calls.length === 1)).toBe(true);
    expect(result).toEqual({
      kind: 'partial_failure',
      failures: [{ clawId: 'claw-b', error: 'lock busy' }],
    });
  });

  it('原始 error 保留：非 Error rejection 经 formatErr 投影为字符串', async () => {
    const result = await closeBridgeContractSystems([
      { clawId: 'claw-a', cs: closeable(async () => { throw 'raw boom'; }) },
    ]);
    expect(result).toEqual({
      kind: 'partial_failure',
      failures: [{ clawId: 'claw-a', error: 'raw boom' }],
    });
  });

  it('失败归因按 cache identity 而非 Promise settle 顺序', async () => {
    // claw-a 的 close 后 settle（reject），claw-b 先 resolve——
    // 失败必须归因 claw-a，而非先 settle 的 claw-b。
    const slow = deferred();
    const pending = closeBridgeContractSystems([
      { clawId: 'claw-a', cs: closeable(() => slow.promise) },
      { clawId: 'claw-b', cs: closeable(async () => ({ failures: [] })) },
    ]);
    slow.reject(new Error('late failure'));
    const result = await pending;
    expect(result).toEqual({
      kind: 'partial_failure',
      failures: [{ clawId: 'claw-a', error: 'late failure' }],
    });
  });

  it('fulfilled failures 全量保留，并与 rejected/sync throw 共同汇总', async () => {
    const entries = [
      {
        clawId: 'claw-a',
        cs: closeable(async () => ({ failures: ['auditor boom', 'termination boom'] })),
      },
      {
        clawId: 'claw-b',
        cs: closeable(() => { throw new Error('sync close boom'); }),
      },
      { clawId: 'claw-c', cs: closeable(async () => ({ failures: [] })) },
    ];

    const result = await closeBridgeContractSystems(entries);

    expect(entries.every(e => e.cs.close.mock.calls.length === 1)).toBe(true);
    expect(result).toEqual({
      kind: 'partial_failure',
      failures: [
        { clawId: 'claw-a', error: 'auditor boom' },
        { clawId: 'claw-a', error: 'termination boom' },
        { clawId: 'claw-b', error: 'sync close boom' },
      ],
    });
  });

  it('延迟 fulfilled failure 未结束前汇总保持 pending', async () => {
    const slow = deferred();
    let settled = false;
    const pending = closeBridgeContractSystems([
      { clawId: 'claw-a', cs: closeable(() => slow.promise) },
      { clawId: 'claw-b', cs: closeable(async () => ({ failures: [] })) },
    ]).then(result => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    slow.resolve({ failures: ['late fulfilled failure'] });
    expect(await pending).toEqual({
      kind: 'partial_failure',
      failures: [{ clawId: 'claw-a', error: 'late fulfilled failure' }],
    });
  });

  it('空集合 → complete（无可观察失败）', async () => {
    expect(await closeBridgeContractSystems([])).toEqual({ kind: 'complete' });
  });
});

describe('phase 1808: disassemble Step 0 消费 typed outcome', () => {
  function makeInstances(result?: ContractBridgeDisposeResult) {
    const requestObservation = {
      observedAt: '2026-11-27T00:00:00.000Z',
      work: 'quiesced' as const,
      pending: [],
      failures: [],
      recoveryRefs: [],
      llm: { resource: 'llm' as const, state: 'held' as const },
    };
    const contractSystemCache: CacheCloseRequestPort | undefined = result === undefined
      ? undefined
      : {
          requestClose: vi.fn(() => {
            const completion: CacheCloseCompletion = {
              ...requestObservation,
              failures: result.kind === 'partial_failure'
                ? result.failures.map((failure, index) => ({
                    stage: 'close' as const,
                    error: failure.error,
                    clawId: failure.clawId,
                    workRef: `instance:${index}:${failure.clawId}`,
                  }))
                : [],
              result,
            };
            return { snapshot: () => completion, completion: Promise.resolve(completion) };
          }),
        };
    return {
      auditWriter: { write: vi.fn() } as unknown as AuditLog,
      runtime: {
        requestStop: vi.fn(() => ({ snapshot: () => requestObservation, completion: Promise.resolve(requestObservation) })),
        stop: vi.fn(async () => ({
          ...requestObservation,
          kind: 'complete',
          llm: { resource: 'llm', state: 'closed' },
        })),
      } as unknown as Runtime,
      streamWriter: { close: vi.fn() } as unknown as StreamWriter,
      contractSystemCache,
    };
  }

  function step0AuditCalls(auditWriter: AuditLog) {
    return (auditWriter.write as ReturnType<typeof vi.fn>).mock.calls.filter(
      c => c[0] === ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_STEP_FAILED && c[1] === 'step=dispose_contract_systems',
    );
  }

  it('partial_failure → DISASSEMBLE_STEP_FAILED audit 逐条携带 clawId 与 error', async () => {
    const instances = makeInstances({
      kind: 'partial_failure',
      failures: [
        { clawId: 'claw-a', error: 'disk gone' },
        { clawId: 'claw-b', error: 'lock busy' },
      ],
    });
    await createDisassemblySession(instances).dispose('SIGTERM');
    expect(step0AuditCalls(instances.auditWriter)).toEqual([
      [
        ASSEMBLY_AUDIT_EVENTS.DISASSEMBLE_STEP_FAILED,
        'step=dispose_contract_systems',
        'result=partial_failure',
        'failure=claw-a:disk gone',
        'failure=claw-b:lock busy',
      ],
    ]);
  });

  it('complete → 不写 Step 0 失败 audit，后续步骤照常', async () => {
    const instances = makeInstances({ kind: 'complete' });
    await createDisassemblySession(instances).dispose('SIGTERM');
    expect(step0AuditCalls(instances.auditWriter)).toEqual([]);
    expect(instances.runtime.stop).toHaveBeenCalled();
  });

  it('disposeContractSystems 缺席 → 无 Step 0 audit（claw 身份不装 bridge）', async () => {
    const instances = makeInstances(undefined);
    await createDisassemblySession(instances).dispose('SIGTERM');
    expect(step0AuditCalls(instances.auditWriter)).toEqual([]);
    expect(instances.runtime.stop).toHaveBeenCalled();
  });
});


const realTempDirs: string[] = [];
const realManagers: ContractSystem[] = [];
const realReleases: Array<() => void> = [];

afterEach(async () => {
  realReleases.splice(0).forEach(release => release());
  await Promise.all(realManagers.splice(0).map(manager => manager.close()));
  await Promise.all(realTempDirs.splice(0).map(cleanupTempDir));
});

function controlledLlm(): LLMOrchestrator {
  const chunks: LLMStreamChunk[] = [
    { type: 'text_delta', delta: JSON.stringify({ passed: true, reason: 'real default pass' }) },
    { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } },
  ];
  return {
    stream: vi.fn((_options: LLMCallOptions): AsyncIterableIterator<LLMStreamChunk> =>
      (async function* () { for (const chunk of chunks) yield chunk; })()),
    call: vi.fn(),
    healthCheck: vi.fn(async () => true),
    getProviderInfo: vi.fn(() => ({ name: 'controlled', model: 'controlled', isFallback: false })),
    getFailureDisposition: vi.fn(() => 'unknown' as const),
    close: vi.fn(async () => {}),
    reloadConfig: vi.fn(),
  } as unknown as LLMOrchestrator;
}

describe('Phase 2253 G: real owner result consumed by Assembly', () => {
  it('public submit → default execution → verdict processing failure → close → bridge', async () => {
    const root = await createTrackedTempDir('chestnut-phase2253-real-bridge-');
    realTempDirs.push(root);
    const clawDir = path.join(root, 'claws', 'bridge-owner');
    await fsp.mkdir(clawDir, { recursive: true });
    const fs = new NodeFileSystem({ baseDir: clawDir });
    const registry = createToolRegistry();
    const llm = controlledLlm();
    const audit = makeAudit();
    const manager = new ContractSystem({
      access: makeTestAgentAccess(),
      permissionChecker: makeTestPermissionChecker(),
      clawDir,
      clawId: 'bridge-owner',
      fs,
      audit: audit.audit,
      llm,
      toolRegistry: registry,
      fsFactory: baseDir => new NodeFileSystem({ baseDir }),
      deliverCancellation: async () => {},
      notifyClaw: vi.fn(),
      // No runner injection: this exercises the real default SubAgent chain.
    });
    realManagers.push(manager);
    const contractId = await manager.create(makeContractYaml({
      title: 'Real close bridge',
      goal: 'Consume owner failures without interpreting business facts',
      subtasks: [
        { id: 't1', description: 'verified' },
        { id: 't2', description: 'keeps active' },
      ],
      verification: [{ subtask_id: 't1', type: 'llm', prompt_file: 'verification/t1.prompt.txt' }],
    }));
    await fs.writeAtomic(
      `contract/active/${contractId}/verification/t1.prompt.txt`,
      'Verify {{evidence}}',
    );
    const internals = manager as unknown as {
      _persistVerificationOutcome(outcome: unknown): Promise<'persisted' | 'idempotent' | 'conflict'>;
    };
    internals._persistVerificationOutcome = async () => {
      throw new Error('real owner persist failure');
    };
    const ctx = makeExecContext({
      clawDir,
      workspaceDir: path.join(clawDir, 'clawspace'),
      syncDir: path.join(clawDir, 'tasks', 'sync'),
      fs,
      llm,
      registry,
    });
    const backgroundDone = waitForNextAuditEvent(
      audit.emitter,
      CONTRACT_AUDIT_EVENTS.VERIFICATION_BACKGROUND_DONE,
    );
    await manager.createSubmitSubtaskTool().execute({ subtask: 't1', evidence: 'evidence' }, ctx);
    await backgroundDone;
    expect(llm.stream).toHaveBeenCalledTimes(1);

    // The failed work has already left the active registry; close must still retain it.
    // Phase 2257 Step E: route the same real Contract.close fulfilled failure through
    // factory admission + the legacy dispose adapter, without interpreting verdicts.
    const cache = createContractSystemCacheLifecycle({
      readerCache: { clawId: 'motion', clear: vi.fn(async () => {}) },
    });
    await cache.forClaw('bridge-owner').create(async () => manager);
    const result = await closeBridgeContractSystems(cache);
    expect(result.kind).toBe('partial_failure');
    if (result.kind !== 'partial_failure') throw new Error('expected owner failure projection');
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0].clawId).toBe('bridge-owner');
    expect(result.failures[0].error).toContain('knownVerdict=passed');
    expect(result.failures[0].error).toContain('real owner persist failure');
    expect((await manager.getProgress(contractId))?.subtasks.t1.status).toBe('in_progress');
  });
});
