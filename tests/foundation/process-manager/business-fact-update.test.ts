/**
 * Phase 1945 Step B: updateActiveBusinessFact —— PM active 槽业务事实更新能力（Phase 2467 去替身）。
 *
 * 覆盖：businessFact 先于 ready 写入、happy path（旧 raw 交还 + readActiveBusinessFact 读回新值）、
 * generation/PID 不匹配、active pid 事实缺失、无 active、malformed active、
 * 写失败（retryable / ENOENT→generation_moved）、旧事实缺失（修复路径）、
 * 旧事实读失败不写新内容。全程真实 NodeFileSystem 临时目录 + 真实 AuditWriter/Reader。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';

import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import type { ProcessManagerContext, DaemonDir } from '../../../src/foundation/process-manager/types.js';
import {
  newProcessGeneration,
  prepareGeneration,
  commitSpawning,
  writeChildPid,
  getActiveDir,
  getSpawningDir,
  inspectBusinessFact,
  GENERATION_FILE,
  PID_FILE,
  READY_FILE,
  BUSINESS_FACT_FILE,
  type ProcessGenerationRecord,
} from '../../../src/foundation/process-manager/generation.js';
import { ProcessManager } from '../../../src/foundation/process-manager/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { registerChildArrival } from '../../../src/foundation/process-manager/child-admission.js';
import {
  captureOwnedProcessRef,
  type ProcessRef,
  type ProcessStartTime,
} from '../../../src/foundation/process-exec/index.js';

describe('phase 1945 Step B: updateActiveBusinessFact（PM active 业务事实更新）', () => {
  let tempDir: string;
  let auditDir: string;
  let nodeFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let daemonDir: DaemonDir;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;
  let ctx: ProcessManagerContext;
  let pm: ProcessManager;
  let selfRef: ProcessRef;
  let selfStartTime: ProcessStartTime;

  const CHILD_PID = process.pid;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('business-fact-data-');
    auditDir = await createTrackedTempDir('business-fact-audit-');
    nodeFs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    daemonDir = testClawDaemonDir(tempDir, 'gen-a');
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
    ctx = { fs: nodeFs, audit };
    pm = new ProcessManager(nodeFs, audit);

    const captured = captureOwnedProcessRef(process.pid);
    if (captured.kind !== 'captured' || captured.target.startTime === undefined) {
      throw new Error('failed to capture real self process identity');
    }
    selfRef = captured.value;
    selfStartTime = captured.target.startTime;

    nodeFs.ensureDirSync(daemonDir);
    const intent = await pm.requestRunMode(daemonDir, 'running');
    expect(intent.kind).toBe('committed');
  });

  afterEach(async () => {
    reader.close();
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  /** 走完整出生协议（含 businessFact）并把 generation 激活到 active。 */
  async function makeActive(
    generationId: string,
    businessFact?: string,
  ): Promise<ProcessGenerationRecord> {
    const record = newProcessGeneration(ctx, daemonDir);
    record.generation_id = generationId;
    prepareGeneration(ctx, record);
    expect(commitSpawning(ctx, record).kind).toBe('committed');
    expect((await writeChildPid(ctx, record, CHILD_PID, selfStartTime, selfRef)).kind).toBe('written');
    const arrival = await registerChildArrival(ctx, daemonDir, {
      generationId,
      pid: CHILD_PID,
      processRef: selfRef,
    });
    expect(arrival.kind).toBe('registered');
    if (arrival.kind !== 'registered') throw new Error('test admission failed');
    const outcome = await pm.activateChildGeneration(daemonDir, {
      generationId,
      pid: CHILD_PID,
      startTime: selfStartTime,
      processRef: selfRef,
      admission: { identityDigest: arrival.identityDigest, evidenceId: arrival.evidenceId },
      ...(businessFact !== undefined ? { businessFact } : {}),
    });
    expect(outcome.kind).toBe('activated');
    return record;
  }

  function readActiveFactRaw(): string {
    return nodeFs.readSync(path.join(getActiveDir(daemonDir), BUSINESS_FACT_FILE));
  }

  // @verifies ProcessManager-BUSINESS-FACT
  it('businessFact 写入失败 → 激活失败且 ready.json 未写入、active 未建立', async () => {
    const generationId = 'gen-biz-before-ready';
    const record = newProcessGeneration(ctx, daemonDir);
    record.generation_id = generationId;
    prepareGeneration(ctx, record);
    expect(commitSpawning(ctx, record).kind).toBe('committed');
    expect((await writeChildPid(ctx, record, CHILD_PID, selfStartTime, selfRef)).kind).toBe('written');
    const arrival = await registerChildArrival(ctx, daemonDir, {
      generationId,
      pid: CHILD_PID,
      processRef: selfRef,
    });
    expect(arrival.kind).toBe('registered');
    if (arrival.kind !== 'registered') throw new Error('test admission failed');

    let injected = false;
    const failingFs = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'writeAtomicExisting') {
          return async (p: string, content: string) => {
            if (!injected && String(p).includes(BUSINESS_FACT_FILE)) {
              injected = true;
              throw new Error('EIO injected on business.json');
            }
            return target.writeAtomicExisting(p, content);
          };
        }
        return Reflect.get(target, prop, target);
      },
    }) as NodeFileSystem;
    const failingPm = new ProcessManager(failingFs, audit);

    const outcome = await failingPm.activateChildGeneration(daemonDir, {
      generationId,
      pid: CHILD_PID,
      startTime: selfStartTime,
      processRef: selfRef,
      admission: { identityDigest: arrival.identityDigest, evidenceId: arrival.evidenceId },
      businessFact: '{"v":1}',
    });

    expect(injected).toBe(true);
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'business_fact_write_failed' });
    expect(nodeFs.existsSync(path.join(getSpawningDir(daemonDir), READY_FILE))).toBe(false);
    expect(nodeFs.existsSync(getActiveDir(daemonDir))).toBe(false);
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('happy path：随代际移入 active、按确切代际读取；update 成功交还旧 raw 并读到新 raw', async () => {
    const record = await makeActive('gen-happy', '{"v":1}');

    expect(inspectBusinessFact(ctx, daemonDir, record.generation_id)).toEqual({
      status: 'ok', raw: '{"v":1}',
    });
    expect(inspectBusinessFact(ctx, daemonDir, 'gen-other').status).toBe('none');
    expect(pm.readActiveBusinessFact(daemonDir)).toEqual({
      kind: 'ok', generationId: 'gen-happy', raw: '{"v":1}',
    });

    const result = await pm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: CHILD_PID },
      '{"v":2}',
    );

    expect(result).toEqual({ kind: 'written', previousRaw: '{"v":1}' });
    expect(readActiveFactRaw()).toBe('{"v":2}');
    const fact = pm.readActiveBusinessFact(daemonDir);
    expect(fact).toEqual({ kind: 'ok', generationId: 'gen-happy', raw: '{"v":2}' });
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('generationId 不匹配 → generation_mismatch，文件内容不变', async () => {
    await makeActive('gen-real', '{"v":1}');

    const result = await pm.updateActiveBusinessFact(
      daemonDir,
      { generationId: 'gen-other', pid: CHILD_PID },
      '{"v":2}',
    );

    expect(result).toEqual({ kind: 'generation_mismatch' });
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('pid 不匹配 → generation_mismatch，文件内容不变', async () => {
    const record = await makeActive('gen-pid', '{"v":1}');

    const result = await pm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: process.pid + 1 },
      '{"v":2}',
    );

    expect(result).toEqual({ kind: 'generation_mismatch' });
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('active pid 事实缺失 → generation_mismatch（只核 PID 数字不够，缺失即不认），文件内容不变', async () => {
    const record = await makeActive('gen-nopid', '{"v":1}');
    await nodeFs.delete(path.join(getActiveDir(daemonDir), PID_FILE));

    const result = await pm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: CHILD_PID },
      '{"v":2}',
    );

    expect(result).toEqual({ kind: 'generation_mismatch' });
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('无 active → no_active', async () => {
    const result = await pm.updateActiveBusinessFact(
      daemonDir,
      { generationId: 'gen-none', pid: CHILD_PID },
      '{"v":2}',
    );
    expect(result).toEqual({ kind: 'no_active' });
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('active generation.json malformed → malformed_active，不写', async () => {
    const record = await makeActive('gen-mal', '{"v":1}');
    nodeFs.writeAtomicSync(path.join(getActiveDir(daemonDir), GENERATION_FILE), 'not json');

    const result = await pm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: CHILD_PID },
      '{"v":2}',
    );

    expect(result.kind).toBe('malformed_active');
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('writeAtomicExisting 注入可重试失败 → retryable_failure，文件内容不变', async () => {
    const record = await makeActive('gen-eio', '{"v":1}');
    const failingFs = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'writeAtomicExisting') {
          return async (p: string, content: string) => {
            if (String(p).includes(BUSINESS_FACT_FILE)) {
              throw new Error('EIO injected');
            }
            return target.writeAtomicExisting(p, content);
          };
        }
        return Reflect.get(target, prop, target);
      },
    }) as NodeFileSystem;
    const failingPm = new ProcessManager(failingFs, audit);

    const result = await failingPm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: CHILD_PID },
      '{"v":2}',
    );

    expect(result.kind).toBe('retryable_failure');
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('writeAtomicExisting 命中 ENOENT（目录已 move 走）→ generation_moved', async () => {
    const record = await makeActive('gen-moved', '{"v":1}');
    const failingFs = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'writeAtomicExisting') {
          return async (p: string, content: string) => {
            if (String(p).includes(BUSINESS_FACT_FILE)) {
              throw Object.assign(new Error('ENOENT injected'), { code: 'ENOENT' });
            }
            return target.writeAtomicExisting(p, content);
          };
        }
        return Reflect.get(target, prop, target);
      },
    }) as NodeFileSystem;
    const failingPm = new ProcessManager(failingFs, audit);

    const result = await failingPm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: CHILD_PID },
      '{"v":2}',
    );

    expect(result).toEqual({ kind: 'generation_moved' });
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('旧 business.json 缺失（修复路径）→ written 且 previousRaw === undefined', async () => {
    const record = await makeActive('gen-nofact');

    const result = await pm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: CHILD_PID },
      '{"v":1}',
    );

    expect(result).toEqual({ kind: 'written', previousRaw: undefined });
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });

  // @verifies ProcessManager-BUSINESS-FACT
  it('旧 business.json 读取非 ENOENT 失败 → retryable_failure，新内容未写入', async () => {
    const record = await makeActive('gen-readfail', '{"v":1}');
    const failingFs = new Proxy(nodeFs, {
      get(target, prop) {
        if (prop === 'readSync') {
          return (p: string) => {
            if (String(p).includes(BUSINESS_FACT_FILE)) {
              throw new Error('EIO injected');
            }
            return target.readSync(p);
          };
        }
        return Reflect.get(target, prop, target);
      },
    }) as NodeFileSystem;
    const failingPm = new ProcessManager(failingFs, audit);

    const result = await failingPm.updateActiveBusinessFact(
      daemonDir,
      { generationId: record.generation_id, pid: CHILD_PID },
      '{"v":2}',
    );

    expect(result.kind).toBe('retryable_failure');
    // 旧 raw 读失败即不写新事实（避免覆盖后丢失旧身份证据）
    expect(readActiveFactRaw()).toBe('{"v":1}');
  });
});
