/**
 * Phase 1873 Step B: activateChildGeneration —— child activation 协议（owner: PM）。
 *
 * 迁移自 daemon.ts `activateOwnGeneration` 的协议矩阵（daemon 侧不再展开协议）：
 * env 缺失 / spawning 缺失 / id mismatch / pid 事实缺失 / pid mismatch /
 * start-time mismatch / stop intent（retire spawning + 失败）/ ready 写入失败 /
 * activate 失败 / happy path（ready 事实 + active 目录 + 审计）/ already_active。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';

import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { makeAudit } from '../../helpers/audit.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext, DaemonDir } from '../../../src/foundation/process-manager/types.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  writeStopIntent,
  inspectActive,
  inspectBusinessFact,
  getSpawningDir,
  getActiveDir,
  getRetiredDirFor,
  READY_FILE,
  BUSINESS_FACT_FILE,
  type ProcessGenerationRecord,
} from '../../../src/foundation/process-manager/generation.js';
import { activateChildGeneration } from '../../../src/foundation/process-manager/index.js';
import { registerChildArrival } from '../../../src/foundation/process-manager/child-admission.js';
import type { ProcessRef } from '../../../src/foundation/process-exec/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { installLegacyProcessRefInspector } from '../../helpers/process-ref-inspector.js';
import { seedOwnerIntent } from '../../helpers/process-owner.js';

describe('phase 1873 Step B: activateChildGeneration（PM 协议 capability）', () => {
  let tempDir: string;
  let nodeFs: FileSystem;
  let daemonDir: DaemonDir;
  let audit: ReturnType<typeof makeAudit>['audit'];
  let ctx: ProcessManagerContext;

  const CHILD_PID = 4321;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('activation-');
    nodeFs = createNoFsyncFileSystem(tempDir);
    daemonDir = testClawDaemonDir(tempDir, 'gen-a');
    ({ audit } = makeAudit());
    ctx = installLegacyProcessRefInspector({ fs: nodeFs, audit, getProcessStartTime: () => undefined });
    seedOwnerIntent(ctx, daemonDir, 'running');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  async function makeSpawning(generationId = 'gen-child', pid = CHILD_PID): Promise<ProcessGenerationRecord> {
    const record = newProcessGeneration(ctx, daemonDir);
    record.generation_id = generationId;
    prepareGeneration(ctx, record);
    const committed = commitSpawning(ctx, record);
    expect(committed.kind).toBe('committed');
    const child = await writeChildPid(ctx, record, pid);
    expect(child.kind).toBe('written');
    return record;
  }

  function exists(absPath: string): boolean {
    return nodeFs.existsSync(absPath);
  }

  async function admit(generationId: string, pid = CHILD_PID) {
    const registered = await registerChildArrival(ctx, daemonDir, {
      generationId,
      pid,
      processRef: `test-ref-${generationId}` as unknown as ProcessRef,
    });
    expect(registered.kind).toBe('registered');
    if (registered.kind !== 'registered') throw new Error('test admission failed');
    return { identityDigest: registered.identityDigest, evidenceId: registered.evidenceId };
  }

  it('happy path：ready 事实 + active 目录 + activated outcome', async () => {
    const record = await makeSpawning();
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      admission: await admit(record.generation_id),
    });

    expect(outcome).toMatchObject({ kind: 'activated' });
    expect(exists(path.join(getSpawningDir(daemonDir), READY_FILE))).toBe(false); // 目录已整体迁 active
    const active = inspectActive(ctx, daemonDir);
    expect(active.status).toBe('ok');
    expect(active.status === 'ok' && active.record.generation_id).toBe(record.generation_id);
  });

  it('env 缺失（generationId undefined）→ failed/generation_env_missing', async () => {
    await makeSpawning();
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: undefined,
      pid: CHILD_PID,
      startTime: undefined,
    });
    expect(outcome).toEqual({
      kind: 'failed',
      stage: 'generation_env_missing',
      reason: 'CHESTNUT_PROCESS_GENERATION env missing',
    });
  });

  it('spawning 缺失 → failed/spawning_not_found', async () => {
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-none',
      pid: CHILD_PID,
      startTime: undefined,
    });
    expect(outcome.kind).toBe('failed');
    expect(outcome.kind === 'failed' && outcome.stage).toBe('spawning_not_found');
    expect(outcome.kind === 'failed' && outcome.reason).toMatch(/spawning generation not found/);
  });

  it('generation id mismatch → failed/generation_id_mismatch', async () => {
    await makeSpawning('gen-real');
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-other',
      pid: CHILD_PID,
      startTime: undefined,
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('generation_id_mismatch');
    expect(outcome.kind === 'failed' && outcome.reason).toBe('spawning generation id mismatch');
  });

  it('pid 事实缺失（writeChildPid 未执行）→ failed/spawning_pid_not_found', async () => {
    const record = newProcessGeneration(ctx, daemonDir);
    record.generation_id = 'gen-nopid';
    prepareGeneration(ctx, record);
    expect(commitSpawning(ctx, record).kind).toBe('committed');
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-nopid',
      pid: CHILD_PID,
      startTime: undefined,
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('spawning_pid_not_found');
    expect(outcome.kind === 'failed' && outcome.reason).toMatch(/spawning pid fact not found/);
  });

  it('pid mismatch → failed/pid_mismatch', async () => {
    await makeSpawning('gen-pid', 1234);
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-pid',
      pid: CHILD_PID,
      startTime: undefined,
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('pid_mismatch');
    expect(outcome.kind === 'failed' && outcome.reason).toBe('spawning pid does not match current process');
  });

  it('start-time mismatch（双方可考）→ failed/start_time_mismatch', async () => {
    const record = newProcessGeneration(ctx, daemonDir);
    record.generation_id = 'gen-st';
    prepareGeneration(ctx, record);
    expect(commitSpawning(ctx, record).kind).toBe('committed');
    // 预置 pid 事实带 start_time='AAA'
    const child = await writeChildPid(ctx, record, CHILD_PID, 'AAA' as never);
    expect(child.kind).toBe('written');
    const mismatchCtx = {
      ...ctx,
      inspectProcessRef: () => ({
        kind: 'gone' as const,
        reason: 'identity_changed' as const,
        evidence: { version: 1 as const, atMs: 0, facts: [] },
      }),
    };
    const outcome = await activateChildGeneration(mismatchCtx, daemonDir, {
      generationId: 'gen-st',
      pid: CHILD_PID,
      startTime: 'BBB' as never,
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('start_time_mismatch');
    expect(outcome.kind === 'failed' && outcome.reason).toBe('spawning process identity mismatch');
  });

  it('stop intent：retire spawning + failed/stop_intent（不在 ready/activate 之后写事实）', async () => {
    const record = await makeSpawning('gen-stop');
    const intent = writeStopIntent(ctx, daemonDir, 'req-1', 'gen-stop', 'spawning');
    expect(intent.kind).toBe('written');
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-stop',
      pid: CHILD_PID,
      startTime: undefined,
      admission: await admit('gen-stop'),
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('stop_intent');
    expect(outcome.kind === 'failed' && outcome.reason).toBe('stop intent recorded before activation');
    // Phase 2280 E05: the child never retires its own live generation; the PM
    // disposer retires after L1 confirms gone, so the spawning directory stays.
    expect(exists(getSpawningDir(daemonDir))).toBe(true);
    expect(exists(getRetiredDirFor(daemonDir, 'gen-stop'))).toBe(false);
    expect(inspectActive(ctx, daemonDir).status).toBe('none');
  });

  it('ready 写入失败（可重试 IO 错误）→ failed/ready_write_failed', async () => {
    const record = await makeSpawning('gen-readyfail');
    const failingFs = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'writeAtomicExisting') {
          return async (p: string, content: string) => {
            if (String(p).includes(READY_FILE)) {
              throw new Error('EIO injected');
            }
            return (target as unknown as Record<string, (p: string, c: string) => Promise<unknown>>).writeAtomicExisting(p, content);
          };
        }
        return (target as unknown as Record<string, unknown>)[prop];
      },
    }) as NodeFileSystem;
    const failingCtx: ProcessManagerContext = { ...ctx, fs: failingFs };
    const outcome = await activateChildGeneration(failingCtx, daemonDir, {
      generationId: 'gen-readyfail',
      pid: CHILD_PID,
      startTime: undefined,
      admission: await admit('gen-readyfail'),
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('ready_write_failed');
    expect(outcome.kind === 'failed' && outcome.reason).toMatch(/ready fact write failed: retryable_failure/);
  });

  it('activate 失败（active 已被其他 generation 占据）→ failed/activate_failed', async () => {
    await makeSpawning('gen-holder');
    const holder = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-holder',
      pid: CHILD_PID,
      startTime: undefined,
      admission: await admit('gen-holder'),
    });
    expect(holder.kind).toBe('activated');

    const genB = newProcessGeneration(ctx, daemonDir);
    genB.generation_id = 'gen-late';
    prepareGeneration(ctx, genB);
    expect(commitSpawning(ctx, genB).kind).toBe('committed');
    expect((await writeChildPid(ctx, genB, CHILD_PID)).kind).toBe('written');

    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-late',
      pid: CHILD_PID,
      startTime: undefined,
      admission: await admit('gen-late'),
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('activate_failed');
    expect(outcome.kind === 'failed' && outcome.reason).toMatch(/generation activation failed: /);
  });

  it('already_active：同 identity 重复激活幂等视为成功', async () => {
    const record = await makeSpawning('gen-re');
    const first = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-re',
      pid: CHILD_PID,
      startTime: undefined,
      admission: await admit('gen-re'),
    });
    expect(first.kind).toBe('activated');
    const second = await activateChildGeneration(ctx, daemonDir, {
      generationId: 'gen-re',
      pid: CHILD_PID,
      startTime: undefined,
    });
    // spawning 已不存在 → 第二次为 spawning_not_found（fail-closed；幂等语义在 activateGeneration 层）
    expect(second.kind).toBe('failed');
    expect(second.kind === 'failed' && second.stage).toBe('spawning_not_found');
  });

  // ── Phase 1927 Step C：opaque 业务事实（business.json）──────────────────────

  it('businessFact：先于 ready 写入并随目录迁 active；inspectBusinessFact 按 exact generation 读回', async () => {
    const record = await makeSpawning('gen-fact');
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      businessFact: '{"opaque":true}',
      admission: await admit(record.generation_id),
    });

    expect(outcome.kind).toBe('activated');
    // 目录已整体迁 active（spawning 无残留）
    expect(exists(path.join(getSpawningDir(daemonDir), BUSINESS_FACT_FILE))).toBe(false);
    expect(exists(path.join(getActiveDir(daemonDir), BUSINESS_FACT_FILE))).toBe(true);
    // PM 不解析内容：raw 原样读回
    const fact = inspectBusinessFact(ctx, daemonDir, record.generation_id);
    expect(fact).toEqual({ status: 'ok', raw: '{"opaque":true}' });
  });

  it('businessFact 缺省：不写 business.json；inspectBusinessFact → none（旧 daemon 语义）', async () => {
    const record = await makeSpawning('gen-nofact');
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      admission: await admit(record.generation_id),
    });

    expect(outcome.kind).toBe('activated');
    expect(exists(path.join(getActiveDir(daemonDir), BUSINESS_FACT_FILE))).toBe(false);
    expect(inspectBusinessFact(ctx, daemonDir, record.generation_id).status).toBe('none');
  });

  it('businessFact 写失败 → failed/business_fact_write_failed，ready 事实未写（顺序保证）', async () => {
    const record = await makeSpawning('gen-factfail');
    const failingFs = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'writeAtomicExisting') {
          return async (p: string, content: string) => {
            if (String(p).includes(BUSINESS_FACT_FILE)) {
              throw new Error('EIO injected');
            }
            return (target as unknown as Record<string, (p: string, c: string) => Promise<unknown>>).writeAtomicExisting(p, content);
          };
        }
        return (target as unknown as Record<string, unknown>)[prop];
      },
    }) as NodeFileSystem;
    const failingCtx: ProcessManagerContext = { ...ctx, fs: failingFs };
    const outcome = await activateChildGeneration(failingCtx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      businessFact: 'x',
      admission: await admit(record.generation_id),
    });
    expect(outcome.kind === 'failed' && outcome.stage).toBe('business_fact_write_failed');
    expect(outcome.kind === 'failed' && outcome.reason).toMatch(/business fact write failed: retryable_failure/);
    // ready 不可见（businessFact 先于 ready；失败即无 ready 承诺）
    expect(exists(path.join(getSpawningDir(daemonDir), READY_FILE))).toBe(false);
  });

  it('inspectBusinessFact：其他 generation 的事实一律不认', async () => {
    const record = await makeSpawning('gen-mine');
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      businessFact: 'mine',
      admission: await admit(record.generation_id),
    });
    expect(outcome.kind).toBe('activated');
    expect(inspectBusinessFact(ctx, daemonDir, 'gen-other').status).toBe('none');
  });

  it('v2 admission：写 ready/activate 前核验已发布的 arrival 事实', async () => {
    const record = await makeSpawning('gen-admitted');
    const processRef = 'child-ref-admitted' as unknown as ProcessRef;
    const registered = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      processRef,
    });
    expect(registered.kind).toBe('registered');
    if (registered.kind !== 'registered') return;

    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      admission: { identityDigest: registered.identityDigest, evidenceId: registered.evidenceId },
    });
    expect(outcome.kind).toBe('activated');
    expect(exists(path.join(getActiveDir(daemonDir), READY_FILE))).toBe(true);
  });

  it('v2 admission：缺失 arrival 时失败且不写 ready/不迁 active', async () => {
    const record = await makeSpawning('gen-unadmitted');
    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      admission: { identityDigest: '0'.repeat(64), evidenceId: 'arrival:missing' },
    });
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'arrival_missing' });
    expect(exists(path.join(getSpawningDir(daemonDir), READY_FILE))).toBe(false);
    expect(exists(getActiveDir(daemonDir))).toBe(false);
  });

  it('v2 admission：arrival 的 pid 与激活身份不一致时失败', async () => {
    const record = await makeSpawning('gen-arrival-mismatch');
    const processRef = 'child-ref-mismatch' as unknown as ProcessRef;
    const registered = await registerChildArrival(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID + 1,
      processRef,
    });
    expect(registered.kind).toBe('registered');
    if (registered.kind !== 'registered') return;

    const outcome = await activateChildGeneration(ctx, daemonDir, {
      generationId: record.generation_id,
      pid: CHILD_PID,
      startTime: undefined,
      admission: { identityDigest: registered.identityDigest, evidenceId: registered.evidenceId },
    });
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'arrival_mismatch' });
    expect(exists(path.join(getSpawningDir(daemonDir), READY_FILE))).toBe(false);
  });
});
