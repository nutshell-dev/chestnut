/**
 * liveness — typed owner via generation active/{generation,pid}.json（Phase 2467 去替身）
 *
 * 全程使用真实 NodeFileSystem + 独立 auditDir 真实 AuditWriter/Reader +
 * 真实 ProcessExec.captureOwnedProcessRef / inspectProcessRef（经 ctx 默认与 pm.liveness 公开入口）：
 * 1. 真实自进程 v1 process_ref → alive{pid}；无 start_time 字段时返回不携带 startTime
 * 2. 篡改真实 v1 process_ref 的 startTime → dead{reason:'identity_changed'}（PID 存活但身份不符）
 * 3. DEAD_PID v1 process_ref → dead{reason:'absent'}（真实 OS 探测确认不存在）
 * 4. missing active → absent{missing_active}；active 无 pid.json → absent{missing_pid}
 * 5. corrupt generation.json / pid.json → malformed{file}；pid 代际不符 → pid_generation_mismatch
 * 6. 非 ENOENT 读失败（generation.json）→ malformed{file:'generation.json'}，cause 保留
 * 7. 不支持版本 process_ref（version 99）→ probe_unavailable{pid,error}（零 mock）
 * 8. describeLiveness 各 kind 渲染快照（纯渲染投影，决策必须走 discriminant）
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { testClawDaemonDir } from '../../helpers/daemon-dir.js';
import * as path from 'path';
import * as fs from 'fs/promises';
import * as fsSync from 'fs';

import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter, type ConfirmedAuditLog } from '../../../src/foundation/audit/index.js';
import { createAuditReader, type AuditReader } from '../../../src/foundation/audit/reader.js';
import { liveness, describeLiveness } from '../../../src/foundation/process-manager/alive.js';
import { ProcessManager } from '../../../src/foundation/process-manager/index.js';
import { formatErr } from '../../../src/foundation/node-utils/index.js';
import { captureOwnedProcessRef, type ProcessRef } from '../../../src/foundation/process-exec/index.js';
import type { ProcessManagerContext } from '../../../src/foundation/process-manager/types.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { writeActiveGenerationSync } from '../../helpers/generation-fixtures.js';
import { DEAD_PID } from '../../helpers/dead-pid.js';
import {
  aliveLiveness,
  deadLiveness,
  absentLiveness,
  malformedLiveness,
  probeUnavailableLiveness,
} from '../../helpers/liveness-fixtures.js';

const TAMPERED_START_TIME = 'Mon Jan  1 00:00:00 2001';
const UNSUPPORTED_REF_VERSION = 99;

describe('liveness typed owner', () => {
  let tempDir: string;
  let auditDir: string;
  let nodeFs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let reader: AuditReader;
  let ctx: ProcessManagerContext;
  let pm: ProcessManager;
  let selfRef: ProcessRef;
  let selfStartTime: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('liveness-data-');
    auditDir = await createTrackedTempDir('liveness-audit-');
    await fs.mkdir(tempDir, { recursive: true });
    nodeFs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    reader = createAuditReader(auditFs, 'audit.tsv');
    ctx = { fs: nodeFs, audit };
    pm = new ProcessManager(nodeFs, audit);

    const captured = captureOwnedProcessRef(process.pid);
    if (captured.kind !== 'captured') throw new Error(`capture self failed: ${captured.kind}`);
    selfRef = captured.value;
    selfStartTime = (JSON.parse(captured.value) as { startTime: string }).startTime;
  });

  afterEach(async () => {
    reader.close();
    const outcome = audit.disposeWithOutcome();
    expect(outcome.observations.every((o) => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
    await cleanupTempDir(auditDir);
  });

  /** 包装真实 fs：指定文件名（ basename ）readSync 抛非 ENOENT 错误，模拟权限/IO 故障。 */
  function fsWithReadFailure(failingFile: string): FileSystem {
    const wrapper = Object.create(nodeFs) as NodeFileSystem;
    wrapper.readSync = (p: string): string => {
      if (p.endsWith(failingFile)) {
        const err = new Error(`EACCES: permission denied, read '${p}'`) as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return nodeFs.readSync(p);
    };
    return wrapper as unknown as FileSystem;
  }

  // @verifies ProcessManager-LIVENESS-QUERY
  it('active + 真实 process_ref + start_time → alive{pid}；pid record start_time 透传（含公开入口）', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'live-claw');
    writeActiveGenerationSync(daemonDir, {
      generationId: 'gen-1', pid: process.pid, processRef: selfRef, startTime: selfStartTime,
    });

    expect(liveness(ctx, daemonDir)).toMatchObject({
      kind: 'alive', generationId: 'gen-1', pid: process.pid, startTime: selfStartTime,
    });
    expect(pm.liveness(daemonDir)).toMatchObject({
      kind: 'alive', generationId: 'gen-1', pid: process.pid, startTime: selfStartTime,
    });
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('active + pid 无 start_time（有真实 process_ref）→ alive{pid} 无 startTime 字段', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'live-no-start');
    writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: process.pid, processRef: selfRef });

    const result = liveness(ctx, daemonDir);
    expect(result).toMatchObject({ kind: 'alive', generationId: 'gen-1', pid: process.pid });
    expect(result).not.toHaveProperty('startTime');
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('相同 PID 篡改 startTime 的 v1 process_ref → dead{reason:identity_changed}（真实 OS 身份核对）', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'identity-changed-claw');
    const tamperedRef = JSON.stringify({
      ...(JSON.parse(selfRef) as Record<string, unknown>),
      startTime: TAMPERED_START_TIME,
    }) as ProcessRef;
    expect(tamperedRef).not.toBe(selfRef);
    writeActiveGenerationSync(daemonDir, {
      generationId: 'gen-1', pid: process.pid, processRef: tamperedRef, startTime: TAMPERED_START_TIME,
    });

    expect(liveness(ctx, daemonDir)).toMatchObject({
      kind: 'dead', generationId: 'gen-1', pid: process.pid, reason: 'identity_changed',
    });
    expect(pm.liveness(daemonDir)).toMatchObject({
      kind: 'dead', generationId: 'gen-1', pid: process.pid, reason: 'identity_changed',
    });
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('DEAD_PID 的 v1 process_ref → dead{reason:absent}（真实 OS 探测确认进程不存在）', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'absent-dead-pid-claw');
    const deadRef = JSON.stringify({
      ...(JSON.parse(selfRef) as Record<string, unknown>),
      pid: DEAD_PID,
    }) as ProcessRef;
    writeActiveGenerationSync(daemonDir, {
      generationId: 'gen-1', pid: DEAD_PID, processRef: deadRef,
    });

    expect(liveness(ctx, daemonDir)).toMatchObject({
      kind: 'dead', generationId: 'gen-1', pid: DEAD_PID, reason: 'absent',
    });
    expect(pm.liveness(daemonDir)).toMatchObject({
      kind: 'dead', generationId: 'gen-1', pid: DEAD_PID, reason: 'absent',
    });
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('missing active generation → absent{missing_active}', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'no-gen');

    expect(liveness(ctx, daemonDir)).toEqual({ kind: 'absent', reason: 'missing_active' });
    expect(pm.liveness(daemonDir)).toEqual({ kind: 'absent', reason: 'missing_active' });
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('active 无 pid.json → absent{missing_pid}', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'no-pid');
    writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: process.pid, processRef: selfRef });
    fsSync.rmSync(path.join(daemonDir, 'status', 'process', 'active', 'pid.json'));

    expect(liveness(ctx, daemonDir)).toEqual({ kind: 'absent', reason: 'missing_pid' });
    expect(pm.liveness(daemonDir)).toEqual({ kind: 'absent', reason: 'missing_pid' });
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('corrupt generation.json → malformed{file:generation.json}', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'corrupt-gen');
    writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: process.pid, processRef: selfRef });
    fsSync.writeFileSync(
      path.join(daemonDir, 'status', 'process', 'active', 'generation.json'),
      'not-json',
      'utf-8',
    );

    const result = liveness(ctx, daemonDir);
    expect(result.kind).toBe('malformed');
    if (result.kind === 'malformed') {
      expect(result.file).toBe('generation.json');
      expect(result.evidence).toBeDefined();
    }
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('corrupt pid.json → malformed{file:pid.json}', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'corrupt-pid');
    writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: process.pid, processRef: selfRef });
    fsSync.writeFileSync(
      path.join(daemonDir, 'status', 'process', 'active', 'pid.json'),
      'not-json',
      'utf-8',
    );

    const result = liveness(ctx, daemonDir);
    expect(result.kind).toBe('malformed');
    if (result.kind === 'malformed') {
      expect(result.file).toBe('pid.json');
      expect(result.evidence).toBeDefined();
    }
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('pid generation_id 与 active 不匹配 → malformed{file:pid.json, evidence:pid_generation_mismatch}', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'mismatch-pid');
    writeActiveGenerationSync(daemonDir, { generationId: 'gen-active', pid: process.pid, processRef: selfRef });
    // 覆盖 pid.json：pid 事实不属于 active generation（磁盘证据完整性损坏，fail-closed 不猜）
    fsSync.writeFileSync(
      path.join(daemonDir, 'status', 'process', 'active', 'pid.json'),
      JSON.stringify({
        schema_version: 1,
        generation_id: 'gen-other',
        pid: process.pid,
        process_ref: selfRef,
        created_at: new Date().toISOString(),
      }),
      'utf-8',
    );

    expect(liveness(ctx, daemonDir)).toEqual({
      kind: 'malformed',
      file: 'pid.json',
      evidence: 'pid_generation_mismatch',
    });
    expect(pm.liveness(daemonDir)).toEqual({
      kind: 'malformed',
      file: 'pid.json',
      evidence: 'pid_generation_mismatch',
    });
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('generation.json 非 ENOENT 读失败 → malformed{file:generation.json}（cause 保留）', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'read-fail-gen');
    writeActiveGenerationSync(daemonDir, { generationId: 'gen-1', pid: process.pid, processRef: selfRef });

    const result = liveness(
      { fs: fsWithReadFailure('generation.json'), audit },
      daemonDir,
    );
    expect(result.kind).toBe('malformed');
    if (result.kind === 'malformed') {
      expect(result.file).toBe('generation.json');
      expect((result.evidence as NodeJS.ErrnoException).code).toBe('EACCES');
    }
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('不支持版本 process_ref（version 99）→ probe_unavailable{pid,error}（真实 decodeProcessFact，零 mock）', () => {
    const daemonDir = testClawDaemonDir(tempDir, 'probe-unavailable-claw');
    const unsupportedRef = JSON.stringify({
      version: UNSUPPORTED_REF_VERSION,
      pid: process.pid,
      startTime: selfStartTime,
    });
    writeActiveGenerationSync(daemonDir, {
      generationId: 'gen-1', pid: process.pid, processRef: unsupportedRef, startTime: selfStartTime,
    });

    const result = liveness(ctx, daemonDir);
    expect(result.kind).toBe('probe_unavailable');
    if (result.kind === 'probe_unavailable') {
      expect(result.pid).toBe(process.pid);
      expect(result.error).toBeDefined();
      expect(describeLiveness(result)).toBe(`probe unavailable: ${formatErr(result.error)}`);
    }
    expect(pm.liveness(daemonDir).kind).toBe('probe_unavailable');
  });
});

describe('describeLiveness rendering (phase 1773 contract)', () => {
  // @verifies ProcessManager-LIVENESS-QUERY
  it('renders alive/dead/absent×2/malformed×2/probe_unavailable', () => {
    expect(describeLiveness(aliveLiveness(123))).toBe('PID 123');
    expect(describeLiveness(aliveLiveness(123, 'Fri May 30 13:00:00 2026'))).toBe('PID 123');
    expect(describeLiveness(deadLiveness(123))).toBe('PID 123 not alive');

    expect(describeLiveness(absentLiveness('missing_active'))).toBe('no active generation');
    expect(describeLiveness(absentLiveness('missing_pid'))).toBe('active generation without pid fact');

    const genErr = new SyntaxError('Unexpected token');
    expect(describeLiveness(malformedLiveness('generation.json', genErr))).toBe(
      `malformed active generation: ${formatErr(genErr)}`,
    );
    expect(describeLiveness(malformedLiveness('pid.json', 'pid_shape_mismatch'))).toBe(
      'malformed active pid: pid_shape_mismatch',
    );
    expect(describeLiveness(malformedLiveness('pid.json', 'pid_generation_mismatch'))).toBe(
      'active pid generation mismatch',
    );

    const probeErr = Object.assign(new Error('Operation not permitted'), { code: 'EPERM' });
    expect(describeLiveness(probeUnavailableLiveness(123, probeErr))).toBe(
      `probe unavailable: ${formatErr(probeErr)}`,
    );
  });

  // @verifies ProcessManager-LIVENESS-QUERY
  it('decision must use discriminant: rendered strings stay stable for mocks/log', () => {
    // 渲染是纯投影：同一 input 恒等（snapshot 稳定性，防止 caller 反推状态）
    const r = probeUnavailableLiveness(7, new Error('boom'));
    expect(describeLiveness(r)).toBe(describeLiveness(r));
  });
});
