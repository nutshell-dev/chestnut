import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { rmSync, mkdirSync, writeFileSync, existsSync, renameSync, promises as fsp } from 'node:fs';

import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import {
  type EnsureRetrospectiveInput,
} from '../../../src/core/evolution-system/index.js';
import { RetrospectiveStore, READY_DIR, DISPATCHING_DIR, SUBMITTED_DIR, CLAIMS_DIR, RETIRED_DIR, ORPHAN_OUTCOMES_DIR } from '../../../src/core/evolution-system/retrospective-store.js';
import { RETRO_AUDIT_EVENTS } from '../../../src/core/evolution-system/retro-audit-events.js';
import { makeContractId, type ContractId } from '../../../src/core/contract/types.js';
import { makeFullTaskId, type FullTaskId } from '../../../src/core/async-task-system/types.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';

function makeAudit(): { audit: AuditLog; events: Array<[string, ...(string | number)[]]> } {
  const events: Array<[string, ...(string | number)[]]> = [];
  const audit: AuditLog = {
    write: (type: string, ...cols: (string | number)[]) => {
      events.push([type, ...cols]);
    },
    preview: (s: string) => s,
    message: (s: string) => s,
    summary: (s: string) => s,
  };
  return { audit, events };
}

function makeInput(overrides?: Partial<EnsureRetrospectiveInput>): EnsureRetrospectiveInput {
  return {
    contractId: makeContractId(`contract-${randomUUID().slice(0, 8)}`),
    targetExecutorId: 'claw-a',
    ...overrides,
  };
}

describe('RetrospectiveStore (Phase 1206 Step B)', () => {
  let baseDir: string;
  let fs: FileSystem;
  let audit: ReturnType<typeof makeAudit>;
  let store: RetrospectiveStore;
  let taskIdSeq: number;

  beforeEach(async () => {
    baseDir = await createTempDir('retro-store-');
    mkdirSync(baseDir, { recursive: true });
    fs = createNoFsyncFileSystem(baseDir);
    audit = makeAudit();
    taskIdSeq = 0;
    store = new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => makeFullTaskId(`00000000-0000-0000-0000-${String(taskIdSeq++).padStart(12, '0')}`),
    });
  });

  afterEach(async () => {
    await cleanupTempDir(baseDir);
  });

  it('ensure writes a v2 ready row (identity only) and returns stable task_id', async () => {
    const input = makeInput();
    const result = await store.ensure(input);
    expect(result.taskId).toBeTruthy();
    expect(result.createdAt).toBeTruthy();

    const readyPath = path.join(baseDir, `${READY_DIR}/${input.contractId}.json`);
    expect(existsSync(readyPath)).toBe(true);

    // Phase 1396 Step M: 新 writer 只保存 contract/executor/task identity
    const onDisk = JSON.parse(await fs.read(`${READY_DIR}/${input.contractId}.json`));
    expect(onDisk).toMatchObject({
      schema_version: 2,
      contract_id: input.contractId,
      target_executor_id: input.targetExecutorId,
    });
    expect(onDisk).not.toHaveProperty('target_claw');
    expect(onDisk).not.toHaveProperty('mode');
    expect(onDisk).not.toHaveProperty('mining_task_id');
    expect(onDisk).not.toHaveProperty('shadow_task_id');

    const committedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED);
    expect(committedEvents).toHaveLength(1);
  });

  it('v1 legacy row is strictly readable and matches ensure by (contractId, executor)', async () => {
    // Phase 1396 Step M: v1 只读兼容 —— 不重写、按 (contract_id, target_claw) 幂等匹配。
    const input = makeInput();
    await fs.ensureDir(READY_DIR);
    const legacyTaskId = '00000000-0000-0000-0000-0000000000aa';
    await fs.writeAtomic(
      `${READY_DIR}/${input.contractId}.json`,
      JSON.stringify({
        schema_version: 1,
        contract_id: input.contractId,
        task_id: legacyTaskId,
        target_claw: input.targetExecutorId,
        created_at: '2026-01-01T00:00:00.000Z',
        mode: 'shadow',
        shadow_task_id: 'legacy-source-task',
      }),
    );

    const ready = await store.listReady();
    expect(ready).toHaveLength(1);
    expect(ready[0]).toMatchObject({
      schema_version: 1,
      contract_id: input.contractId,
      target_claw: input.targetExecutorId,
      mode: 'shadow',
      shadow_task_id: 'legacy-source-task',
    });

    const again = await store.ensure(input);
    expect(again.taskId).toBe(legacyTaskId);

    const conflict = store.ensure({ ...input, targetExecutorId: 'claw-b' });
    await expect(conflict).rejects.toThrow(/registration conflict/);
  });

  it('ensure is idempotent for identical input', async () => {
    const input = makeInput();
    const first = await store.ensure(input);
    const second = await store.ensure(input);
    expect(second.taskId).toBe(first.taskId);
    expect(second.createdAt).toBe(first.createdAt);

    const readyFiles = await fs.list(READY_DIR, { includeDirs: false });
    expect(readyFiles).toHaveLength(1);
  });

  it('ensure rejects mismatched re-registration', async () => {
    const input = makeInput();
    await store.ensure(input);
    await expect(store.ensure({ ...input, targetExecutorId: 'claw-b' })).rejects.toThrow(/registration conflict/);

    const conflictEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_REGISTRATION_CONFLICT);
    expect(conflictEvents).toHaveLength(1);
  });

  it('beginDispatch acquires ready row', async () => {
    const input = makeInput();
    await store.ensure(input);

    const disposition = await store.beginDispatch(input.contractId);
    expect(disposition).toBe('acquired');

    expect(existsSync(path.join(baseDir, `${READY_DIR}/${input.contractId}.json`))).toBe(false);
    expect(existsSync(path.join(baseDir, `${DISPATCHING_DIR}/${input.contractId}.json`))).toBe(true);
  });

  it('beginDispatch returns submitted if row already submitted', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);
    const row = await store.readDispatching(input.contractId);
    expect(row).toBeTruthy();
    await store.markSubmitted(input.contractId);

    const disposition = await store.beginDispatch(input.contractId);
    expect(disposition).toBe('submitted');
  });

  it('beginDispatch returns busy if row is dispatching', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);

    const disposition = await store.beginDispatch(input.contractId);
    expect(disposition).toBe('busy');
  });

  it('beginDispatch returns missing for unknown contract', async () => {
    const disposition = await store.beginDispatch(makeContractId('unknown'));
    expect(disposition).toBe('missing');
  });

  it('markSubmitted moves dispatching to submitted', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);
    await store.markSubmitted(input.contractId);

    expect(existsSync(path.join(baseDir, `${DISPATCHING_DIR}/${input.contractId}.json`))).toBe(false);
    expect(existsSync(path.join(baseDir, `${SUBMITTED_DIR}/${input.contractId}.json`))).toBe(true);

    const submittedRow = await store.readSubmitted(input.contractId);
    expect(submittedRow).toBeTruthy();
    expect(submittedRow!.contract_id).toBe(input.contractId);
  });

  it('concurrent beginDispatch only one acquires', async () => {
    const input = makeInput();
    await store.ensure(input);

    const results = await Promise.all([
      store.beginDispatch(input.contractId),
      store.beginDispatch(input.contractId),
      store.beginDispatch(input.contractId),
    ]);

    const acquiredCount = results.filter(r => r === 'acquired').length;
    expect(acquiredCount).toBe(1);

    const dispatchingFiles = await fs.list(DISPATCHING_DIR, { includeDirs: false });
    expect(dispatchingFiles).toHaveLength(1);
  });

  it('lists rows sorted by created_at then contract_id', async () => {
    const inputA = makeInput({ contractId: makeContractId('contract-a') });
    const inputB = makeInput({ contractId: makeContractId('contract-b') });
    const inputC = makeInput({ contractId: makeContractId('contract-c') });

    await store.ensure(inputB);
    await store.ensure(inputA);
    await store.ensure(inputC);

    const ready = await store.listReady();
    // Rows are sorted by created_at ascending; contract-b was registered first.
    expect(ready.map(r => r.contract_id)).toEqual([inputB.contractId, inputA.contractId, inputC.contractId]);
  });

  it('corrupt row is preserved and audited but not returned', async () => {
    const contractId = makeContractId('corrupt');
    await fs.ensureDir(READY_DIR);
    await fs.writeAtomic(`${READY_DIR}/${contractId}.json`, 'not-json');

    const list = await store.listReady();
    expect(list).toHaveLength(0);

    const corruptEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT);
    expect(corruptEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('future-version row is preserved and audited but not returned', async () => {
    const contractId = makeContractId('future');
    await fs.ensureDir(READY_DIR);
    await fs.writeAtomic(
      `${READY_DIR}/${contractId}.json`,
      JSON.stringify({ schema_version: 99, contract_id: contractId, task_id: 'x', target_claw: 'a', created_at: '2026-01-01' }),
    );

    const list = await store.listReady();
    expect(list).toHaveLength(0);

    const futureEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_FUTURE_VERSION);
    expect(futureEvents).toHaveLength(1);
  });

  it('multi-state row fails ensure and beginDispatch', async () => {
    const input = makeInput();
    await fs.ensureDir(READY_DIR);
    await fs.ensureDir(DISPATCHING_DIR);
    await fs.writeAtomic(`${READY_DIR}/${input.contractId}.json`, JSON.stringify({ schema_version: 1, contract_id: input.contractId, task_id: '00000000-0000-0000-0000-000000000000', target_claw: input.targetExecutorId, created_at: '2026-01-01' }));
    await fs.writeAtomic(`${DISPATCHING_DIR}/${input.contractId}.json`, JSON.stringify({ schema_version: 1, contract_id: input.contractId, task_id: '00000000-0000-0000-0000-000000000001', target_claw: input.targetExecutorId, created_at: '2026-01-01' }));

    await expect(store.ensure(input)).rejects.toThrow(/multiple states/);
    await expect(store.beginDispatch(input.contractId)).rejects.toThrow(/multiple states/);

    const multiStateEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_MULTI_STATE);
    expect(multiStateEvents).toHaveLength(2);
  });

});

describe('RetrospectiveStore.ensure concurrency (Phase 1902 Step C)', () => {
  let baseDir: string;
  let fs: FileSystem;
  let audit: ReturnType<typeof makeAudit>;
  let store: RetrospectiveStore;
  let taskIdSeq: number;

  beforeEach(async () => {
    baseDir = await createTempDir('retro-store-race-');
    mkdirSync(baseDir, { recursive: true });
    fs = createNoFsyncFileSystem(baseDir);
    audit = makeAudit();
    taskIdSeq = 0;
    store = new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => makeFullTaskId(`00000000-0000-0000-0000-${String(taskIdSeq++).padStart(12, '0')}`),
    });
  });

  afterEach(async () => {
    await cleanupTempDir(baseDir);
  });

  function makeRaceStore(taskIdSeed: number): RetrospectiveStore {
    return new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => makeFullTaskId(`00000000-0000-0000-0000-${String(taskIdSeed).padStart(12, '0')}`),
    });
  }

  it('concurrent ensure with identical input commits exactly one row and one task identity', async () => {
    const input = makeInput();
    const stores = Array.from({ length: 5 }, (_, i) => makeRaceStore(i + 1));

    const results = await Promise.all(stores.map(s => s.ensure(input)));

    const taskIds = new Set(results.map(r => r.taskId));
    expect(taskIds.size).toBe(1);
    const createdAts = new Set(results.map(r => r.createdAt));
    expect(createdAts.size).toBe(1);

    const readyFiles = await fs.list(READY_DIR, { includeDirs: false });
    expect(readyFiles).toHaveLength(1);

    const committedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED);
    expect(committedEvents).toHaveLength(1);
  });

  it('concurrent ensure with different executors yields exactly one winner and one conflict', async () => {
    const contractId = makeContractId('contract-race');
    const storeA = makeRaceStore(1);
    const storeB = makeRaceStore(2);

    const settled = await Promise.allSettled([
      storeA.ensure({ contractId, targetExecutorId: 'claw-a' }),
      storeB.ensure({ contractId, targetExecutorId: 'claw-b' }),
    ]);

    const fulfilled = settled.filter(r => r.status === 'fulfilled');
    const rejected = settled.filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/registration conflict/);

    const readyFiles = await fs.list(READY_DIR, { includeDirs: false });
    expect(readyFiles).toHaveLength(1);

    const committedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED);
    expect(committedEvents).toHaveLength(1);
  });

  it('claim winner 的 row 发布被同身份并发重建者抢先：replay 匹配仍恰好登记一次 committed（phase 1920）', async () => {
    const input = makeInput();
    // 确定性屏障：winner 首次写 ready row 时，先由「同身份重建者」抢先发布同一内容，
    // winner 的 writeExclusive 必现 EEXIST → 走 _replayRowAgainstClaim 路径。
    let armed = true;
    const rigged = new (class extends NodeFileSystem {
      override async writeExclusive(relativePath: string, content: string): Promise<void> {
        if (armed && relativePath.startsWith(READY_DIR)) {
          armed = false;
          await super.writeExclusive(relativePath, content); // 重建者抢先发布（同身份字节）
        }
        return super.writeExclusive(relativePath, content); // winner 写 → EEXIST
      }
    })({ baseDir });
    const raceStore = new RetrospectiveStore({
      fs: rigged,
      audit: audit.audit,
      generateTaskId: () => makeFullTaskId('00000000-0000-0000-0000-0000000000cc'),
    });

    const result = await raceStore.ensure(input);
    expect(result.taskId).toBe(makeFullTaskId('00000000-0000-0000-0000-0000000000cc'));
    const readyFiles = await fs.list(READY_DIR, { includeDirs: false });
    expect(readyFiles).toHaveLength(1);
    // committed 恰好一次：row 由本 claim 代数提交，winner 路径不缺席
    const committedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED);
    expect(committedEvents).toHaveLength(1);
    // 后续同输入 ensure 走 replay，不再补发 committed
    await raceStore.ensure(input);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toHaveLength(1);
  });

  it('replays winner identity when the winner claims and is dispatched while the loser is mid-scan (Phase 1904 barrier)', async () => {
    const input = makeInput();
    const winnerTaskId = makeFullTaskId('00000000-0000-0000-0000-0000000000aa');
    const winnerClaim = JSON.stringify({
      schema_version: 1,
      contract_id: input.contractId,
      task_id: winnerTaskId,
      target_executor_id: input.targetExecutorId,
      created_at: '2026-01-01T00:00:00.000Z',
    });
    const winnerRow = JSON.stringify({
      schema_version: 2,
      contract_id: input.contractId,
      task_id: winnerTaskId,
      target_executor_id: input.targetExecutorId,
      created_at: '2026-01-01T00:00:00.000Z',
    });

    // 屏障：L 初扫三态为空后，W 建 final claim、写 ready row 并 move 到
    // dispatching；L 取得 marker 后必须采用 final，而不是覆盖 W 的身份。
    class WinnerClaimedAndMovedFs extends NodeFileSystem {
      private barrierArmed = true;
      override mkdirExclusiveSync(p: string): string {
        if (this.barrierArmed && p === `${CLAIMS_DIR}/${input.contractId}.creating`) {
          this.barrierArmed = false;
          const finalPath = `${CLAIMS_DIR}/${input.contractId}.json`;
          writeFileSync(path.join(baseDir, finalPath), winnerClaim);
          const winnerReadyPath = `${READY_DIR}/${input.contractId}.json`;
          writeFileSync(path.join(baseDir, winnerReadyPath), winnerRow);
          renameSync(
            path.join(baseDir, winnerReadyPath),
            path.join(baseDir, winnerReadyPath.replace(READY_DIR, DISPATCHING_DIR)),
          );
        }
        return super.mkdirExclusiveSync(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new WinnerClaimedAndMovedFs({ baseDir }), audit: audit.audit });
    const result = await raceStore.ensure(input);

    // L 必须 replay W 的身份，不得生成第二 task/row
    expect(result.taskId).toBe(winnerTaskId);
    expect(result.createdAt).toBe('2026-01-01T00:00:00.000Z');
    expect(existsSync(path.join(baseDir, `${READY_DIR}/${input.contractId}.json`))).toBe(false);
    expect(existsSync(path.join(baseDir, `${DISPATCHING_DIR}/${input.contractId}.json`))).toBe(true);

    const claimFiles = await fs.list(CLAIMS_DIR, { includeDirs: false });
    expect(claimFiles).toHaveLength(1);

    const committedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED);
    expect(committedEvents).toHaveLength(0);
  });

  it('fails closed with indeterminate when ready-row EEXIST conflicts after claim but no row ever becomes readable', async () => {
    const input = makeInput();

    class PhantomConflictFs extends NodeFileSystem {
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (p.startsWith(READY_DIR)) {
          const err = new Error('file already exists') as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        return super.writeExclusive(p, content);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new PhantomConflictFs({ baseDir }), audit: audit.audit });
    await expect(raceStore.ensure(input)).rejects.toThrow(/indeterminate/);

    // 不静默生成新 task：任何状态目录都没有该 contract 的 row
    for (const dir of [READY_DIR, DISPATCHING_DIR, SUBMITTED_DIR]) {
      expect(existsSync(path.join(baseDir, `${dir}/${input.contractId}.json`))).toBe(false);
    }

    const readFailed = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_READ_FAILED);
    expect(readFailed.some(e => e.includes('reason=ensure_identity_indeterminate'))).toBe(true);
  });

  it('rebuilds the ready row from a committed claim after a crash window (claim exists, no row)', async () => {
    const input = makeInput();
    const claimTaskId = makeFullTaskId('00000000-0000-0000-0000-0000000000cc');
    await fs.ensureDir(CLAIMS_DIR);
    await fs.writeAtomic(`${CLAIMS_DIR}/${input.contractId}.json`, JSON.stringify({
      schema_version: 1,
      contract_id: input.contractId,
      task_id: claimTaskId,
      target_executor_id: input.targetExecutorId,
      created_at: '2026-02-02T00:00:00.000Z',
    }));

    // 崩溃窗口：claim 已提交、row 从未发布 —— 不得生成新 task id
    const raceStore = new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => makeFullTaskId('00000000-0000-0000-0000-0000000000ff'),
    });
    const result = await raceStore.ensure(input);

    expect(result.taskId).toBe(claimTaskId);
    expect(result.createdAt).toBe('2026-02-02T00:00:00.000Z');

    const onDisk = JSON.parse(await fs.read(`${READY_DIR}/${input.contractId}.json`));
    expect(onDisk).toMatchObject({
      schema_version: 2,
      contract_id: input.contractId,
      task_id: claimTaskId,
      target_executor_id: input.targetExecutorId,
    });

    const rebuiltEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_CLAIM_ROW_REBUILT);
    expect(rebuiltEvents).toHaveLength(1);
    const committedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED);
    expect(committedEvents).toHaveLength(0);

    // 重建后重试幂等：同 task id，不再重建、不再 committed
    const again = await raceStore.ensure(input);
    expect(again.taskId).toBe(claimTaskId);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_CLAIM_ROW_REBUILT)).toHaveLength(1);
  });

  it('fails closed on a durably corrupt claim without creating any row', async () => {
    const input = makeInput();
    await fs.ensureDir(CLAIMS_DIR);
    await fs.writeAtomic(`${CLAIMS_DIR}/${input.contractId}.json`, 'not-json');

    await expect(store.ensure(input)).rejects.toThrow(/indeterminate/);

    for (const dir of [READY_DIR, DISPATCHING_DIR, SUBMITTED_DIR]) {
      expect(existsSync(path.join(baseDir, `${dir}/${input.contractId}.json`))).toBe(false);
    }

    const readFailed = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_READ_FAILED);
    expect(readFailed.some(e => e.includes('reason=ensure_claim_indeterminate'))).toBe(true);
  });

  it('tolerates a half-written claim that completes during the reread window', async () => {
    const input = makeInput();
    const claimTaskId = makeFullTaskId('00000000-0000-0000-0000-0000000000dd');
    await fs.ensureDir(CLAIMS_DIR);
    // writeExclusive 先发布路径再完成内容写：首次读到空串，重读得到完整内容
    await fs.writeAtomic(`${CLAIMS_DIR}/${input.contractId}.json`, JSON.stringify({
      schema_version: 1,
      contract_id: input.contractId,
      task_id: claimTaskId,
      target_executor_id: input.targetExecutorId,
      created_at: '2026-03-03T00:00:00.000Z',
    }));

    class PartialClaimFs extends NodeFileSystem {
      private servedPartial = false;
      override async read(p: string): Promise<string> {
        if (!this.servedPartial && p.startsWith(CLAIMS_DIR)) {
          this.servedPartial = true;
          return '';
        }
        return super.read(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new PartialClaimFs({ baseDir }), audit: audit.audit });
    const result = await raceStore.ensure(input);

    // claim 匹配但 row 缺失 → 以 claim 身份重建，不生成新 task id
    expect(result.taskId).toBe(claimTaskId);
    const rebuiltEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_CLAIM_ROW_REBUILT);
    expect(rebuiltEvents).toHaveLength(1);
  });

  it('backfills a stable claim once for a legacy row and replays afterwards', async () => {
    const input = makeInput();
    const legacyTaskId = makeFullTaskId('00000000-0000-0000-0000-0000000000bb');
    await fs.ensureDir(DISPATCHING_DIR);
    await fs.writeAtomic(`${DISPATCHING_DIR}/${input.contractId}.json`, JSON.stringify({
      schema_version: 2,
      contract_id: input.contractId,
      task_id: legacyTaskId,
      target_executor_id: input.targetExecutorId,
      created_at: '2026-01-15T00:00:00.000Z',
    }));

    const first = await store.ensure(input);
    expect(first.taskId).toBe(legacyTaskId);

    // 旧 row 一次性迁移：claim 以 row 身份补建
    const claim = JSON.parse(await fs.read(`${CLAIMS_DIR}/${input.contractId}.json`));
    expect(claim).toMatchObject({
      schema_version: 1,
      contract_id: input.contractId,
      task_id: legacyTaskId,
      target_executor_id: input.targetExecutorId,
    });
    const backfilled = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_CLAIM_BACKFILLED);
    expect(backfilled).toHaveLength(1);

    // 再次调用只 replay，不重复补建
    const second = await store.ensure(input);
    expect(second.taskId).toBe(legacyTaskId);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_CLAIM_BACKFILLED)).toHaveLength(1);
  });

  it('fails closed when claim and row identities disagree', async () => {
    const input = makeInput();
    await fs.ensureDir(CLAIMS_DIR);
    await fs.ensureDir(READY_DIR);
    await fs.writeAtomic(`${CLAIMS_DIR}/${input.contractId}.json`, JSON.stringify({
      schema_version: 1,
      contract_id: input.contractId,
      task_id: '00000000-0000-0000-0000-000000000011',
      target_executor_id: input.targetExecutorId,
      created_at: '2026-01-01T00:00:00.000Z',
    }));
    await fs.writeAtomic(`${READY_DIR}/${input.contractId}.json`, JSON.stringify({
      schema_version: 2,
      contract_id: input.contractId,
      task_id: '00000000-0000-0000-0000-000000000022',
      target_executor_id: input.targetExecutorId,
      created_at: '2026-01-01T00:00:00.000Z',
    }));

    await expect(store.ensure(input)).rejects.toThrow(/claim\/row identity mismatch/);

    const conflicts = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_REGISTRATION_CONFLICT);
    expect(conflicts.some(e => e.includes('reason=claim_row_identity_mismatch'))).toBe(true);
  });

  it('fails closed with indeterminate when claim EEXIST conflicts but the claim never becomes readable', async () => {
    const input = makeInput();

    class PhantomClaimFs extends NodeFileSystem {
      override mkdirExclusiveSync(p: string): string {
        if (p === `${CLAIMS_DIR}/${input.contractId}.creating`) {
          const err = new Error('directory already exists') as NodeJS.ErrnoException;
          err.code = 'EEXIST';
          throw err;
        }
        return super.mkdirExclusiveSync(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new PhantomClaimFs({ baseDir }), audit: audit.audit });
    await expect(raceStore.ensure(input)).rejects.toThrow(/indeterminate/);

    for (const dir of [READY_DIR, DISPATCHING_DIR, SUBMITTED_DIR]) {
      expect(existsSync(path.join(baseDir, `${dir}/${input.contractId}.json`))).toBe(false);
    }

    const readFailed = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_READ_FAILED);
    expect(readFailed.some(e => e.includes('reason=ensure_claim_indeterminate'))).toBe(true);
  });

  it('replays the same task identity after the row reaches submitted', async () => {
    const input = makeInput();
    const first = await store.ensure(input);
    await store.beginDispatch(input.contractId);
    await store.markSubmitted(input.contractId);

    const again = await store.ensure(input);
    expect(again.taskId).toBe(first.taskId);
    expect(again.createdAt).toBe(first.createdAt);

    const committedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED);
    expect(committedEvents).toHaveLength(1);
  });

  it('loser observes creating intent and completes publication without a second identity or corrupt audit (Phase 2155 B5)', async () => {
    const input = makeInput();
    const winnerTaskId = makeFullTaskId('00000000-0000-0000-0000-0000000000a5');
    const intentPath = `${CLAIMS_DIR}/${input.contractId}.creating/intent.json`;
    let releaseIntent!: () => void;
    let signalIntent!: () => void;
    const intentHeld = new Promise<void>((resolve) => { releaseIntent = resolve; });
    const intentPublished = new Promise<void>((resolve) => { signalIntent = resolve; });

    class CreatingBarrierFs extends NodeFileSystem {
      private armed = true;
      override async writeAtomic(p: string, content: string) {
        if (this.armed && p === intentPath) {
          this.armed = false;
          const result = await super.writeAtomic(p, content);
          signalIntent();
          await intentHeld;
          return result;
        }
        return super.writeAtomic(p, content);
      }
    }

    const rigged = new CreatingBarrierFs({ baseDir });
    const winnerStore = new RetrospectiveStore({
      fs: rigged,
      audit: audit.audit,
      generateTaskId: () => winnerTaskId,
    });
    const loserStore = new RetrospectiveStore({
      fs: rigged,
      audit: audit.audit,
      generateTaskId: () => { throw new Error('loser must not generate a second task id'); },
    });

    const winner = winnerStore.ensure(input);
    await intentPublished;
    expect(await fs.exists(intentPath)).toBe(true);
    expect(await fs.exists(`${CLAIMS_DIR}/${input.contractId}.json`)).toBe(false);

    // creator 仍暂停在 intent 返回前；loser 必须凭 creating/intent 完成 final+row。
    const loser = await loserStore.ensure(input);
    expect(loser.taskId).toBe(winnerTaskId);
    releaseIntent();
    const won = await winner;
    expect(won.taskId).toBe(winnerTaskId);
    expect(won.createdAt).toBe(loser.createdAt);

    expect(await fs.list(READY_DIR, { includeDirs: false })).toHaveLength(1);
    expect(await fs.exists(`${CLAIMS_DIR}/${input.contractId}.creating`)).toBe(false);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT)).toEqual([]);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toHaveLength(1);
  });

  it('crash after marker but before intent stays creating/indeterminate and preserves evidence', async () => {
    const input = makeInput();
    const marker = `${CLAIMS_DIR}/${input.contractId}.creating`;
    const intent = `${marker}/intent.json`;

    class CrashBeforeIntentFs extends NodeFileSystem {
      override async writeAtomic(p: string, content: string) {
        if (p === intent) throw new Error('simulated crash before intent');
        return super.writeAtomic(p, content);
      }
    }
    const crashed = new RetrospectiveStore({
      fs: new CrashBeforeIntentFs({ baseDir }),
      audit: audit.audit,
      generateTaskId: () => makeFullTaskId('00000000-0000-0000-0000-0000000000b5'),
    });
    await expect(crashed.ensure(input)).rejects.toThrow(/simulated crash/);

    const retry = new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => { throw new Error('creating marker must not mint another task id'); },
    });
    await expect(retry.ensure(input)).rejects.toThrow(/indeterminate/);
    expect(await fs.exists(marker)).toBe(true);
    expect(await fs.exists(intent)).toBe(false);
    expect(await fs.exists(`${CLAIMS_DIR}/${input.contractId}.json`)).toBe(false);
    expect(existsSync(path.join(baseDir, `${READY_DIR}/${input.contractId}.json`))).toBe(false);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toEqual([]);
  });

  it('recovers from a crash after atomic intent but before final claim', async () => {
    const input = makeInput();
    const taskId = makeFullTaskId('00000000-0000-0000-0000-0000000000c5');
    const marker = `${CLAIMS_DIR}/${input.contractId}.creating`;
    const intent = `${marker}/intent.json`;

    class CrashAfterIntentFs extends NodeFileSystem {
      private armed = true;
      override async writeAtomic(p: string, content: string) {
        if (this.armed && p === intent) {
          this.armed = false;
          await super.writeAtomic(p, content);
          throw new Error('simulated crash after intent');
        }
        return super.writeAtomic(p, content);
      }
    }
    const crashed = new RetrospectiveStore({
      fs: new CrashAfterIntentFs({ baseDir }),
      audit: audit.audit,
      generateTaskId: () => taskId,
    });
    await expect(crashed.ensure(input)).rejects.toThrow(/simulated crash after intent/);
    expect(await fs.exists(intent)).toBe(true);
    expect(await fs.exists(`${CLAIMS_DIR}/${input.contractId}.json`)).toBe(false);

    const retry = new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => { throw new Error('intent recovery must not generate a task id'); },
    });
    const recovered = await retry.ensure(input);
    expect(recovered.taskId).toBe(taskId);
    expect(JSON.parse(await fs.read(`${CLAIMS_DIR}/${input.contractId}.json`)).task_id).toBe(taskId);
    expect(JSON.parse(await fs.read(`${READY_DIR}/${input.contractId}.json`)).task_id).toBe(taskId);
    expect(await fs.exists(marker)).toBe(false);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_CLAIM_ROW_REBUILT)).toHaveLength(1);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toEqual([]);
  });

  it('recovers when atomic final claim write fails after intent', async () => {
    const input = makeInput();
    const taskId = makeFullTaskId('00000000-0000-0000-0000-0000000000d5');
    const final = `${CLAIMS_DIR}/${input.contractId}.json`;

    class FinalWriteFailsFs extends NodeFileSystem {
      override async writeAtomic(p: string, content: string) {
        if (p === final) throw new Error('simulated final write failure');
        return super.writeAtomic(p, content);
      }
    }
    const crashed = new RetrospectiveStore({
      fs: new FinalWriteFailsFs({ baseDir }),
      audit: audit.audit,
      generateTaskId: () => taskId,
    });
    await expect(crashed.ensure(input)).rejects.toThrow(/simulated final write failure/);
    expect(await fs.exists(`${CLAIMS_DIR}/${input.contractId}.creating/intent.json`)).toBe(true);
    expect(await fs.exists(final)).toBe(false);

    const recovered = await new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => { throw new Error('failed final write must recover from intent'); },
    }).ensure(input);
    expect(recovered.taskId).toBe(taskId);
    expect(JSON.parse(await fs.read(final)).task_id).toBe(taskId);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toEqual([]);
  });

  it('final claim wins after a crash before row and stale marker cleanup', async () => {
    const input = makeInput();
    const taskId = makeFullTaskId('00000000-0000-0000-0000-0000000000e5');
    const final = `${CLAIMS_DIR}/${input.contractId}.json`;
    const marker = `${CLAIMS_DIR}/${input.contractId}.creating`;

    class CrashAfterFinalFs extends NodeFileSystem {
      private armed = true;
      override async writeAtomic(p: string, content: string) {
        if (this.armed && p === final) {
          this.armed = false;
          await super.writeAtomic(p, content);
          throw new Error('simulated crash after final');
        }
        return super.writeAtomic(p, content);
      }
    }
    const crashed = new RetrospectiveStore({
      fs: new CrashAfterFinalFs({ baseDir }),
      audit: audit.audit,
      generateTaskId: () => taskId,
    });
    await expect(crashed.ensure(input)).rejects.toThrow(/simulated crash after final/);
    const finalEvidence = await fs.read(final);
    expect(await fs.exists(marker)).toBe(true);
    expect(existsSync(path.join(baseDir, `${READY_DIR}/${input.contractId}.json`))).toBe(false);

    const recovered = await new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => { throw new Error('final recovery must not generate a task id'); },
    }).ensure(input);
    expect(recovered.taskId).toBe(taskId);
    expect(await fs.read(final)).toBe(finalEvidence);
    expect(await fs.exists(marker)).toBe(false);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_CLAIM_ROW_REBUILT)).toHaveLength(1);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toEqual([]);
  });

  it('audits marker cleanup failure separately and replays without duplicate committed audit', async () => {
    const input = makeInput();
    const marker = `${CLAIMS_DIR}/${input.contractId}.creating`;

    class CleanupFailsFs extends NodeFileSystem {
      override async removeDir(p: string): Promise<void> {
        if (p === marker) throw new Error('simulated marker cleanup failure');
        return super.removeDir(p);
      }
    }
    const cleanupStore = new RetrospectiveStore({
      fs: new CleanupFailsFs({ baseDir }),
      audit: audit.audit,
      generateTaskId: () => makeFullTaskId('00000000-0000-0000-0000-0000000000f5'),
    });
    const first = await cleanupStore.ensure(input);
    expect(await fs.exists(marker)).toBe(true);
    expect(audit.events.some(e =>
      e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_READ_FAILED && e.includes('reason=claim_marker_cleanup_failed'),
    )).toBe(true);

    const second = await store.ensure(input);
    expect(second).toEqual(first);
    expect(await fs.exists(marker)).toBe(false);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toHaveLength(1);
  });

  it('permanently corrupt intent is preserved and never treated as absent', async () => {
    const input = makeInput();
    const marker = `${CLAIMS_DIR}/${input.contractId}.creating`;
    const intent = `${marker}/intent.json`;
    await fs.ensureDir(marker);
    await fs.writeAtomic(intent, 'not-json');

    const observing = new RetrospectiveStore({
      fs,
      audit: audit.audit,
      generateTaskId: () => { throw new Error('corrupt intent must not mint a task id'); },
    });
    await expect(observing.ensure(input)).rejects.toThrow(/indeterminate/);
    expect(await fs.read(intent)).toBe('not-json');
    expect(await fs.exists(`${CLAIMS_DIR}/${input.contractId}.json`)).toBe(false);
    expect(existsSync(path.join(baseDir, `${READY_DIR}/${input.contractId}.json`))).toBe(false);
    expect(audit.events.some(e =>
      e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_READ_FAILED && e.includes('reason=ensure_claim_indeterminate'),
    )).toBe(true);
  });

});

describe('RetrospectiveStore ready row stable read (Phase 1921 Step B)', () => {
  let baseDir: string;
  let fs: FileSystem;
  let audit: ReturnType<typeof makeAudit>;
  let store: RetrospectiveStore;

  beforeEach(async () => {
    baseDir = await createTempDir('retro-row-stable-');
    mkdirSync(baseDir, { recursive: true });
    fs = createNoFsyncFileSystem(baseDir);
    audit = makeAudit();
    store = new RetrospectiveStore({ fs, audit: audit.audit });
  });

  afterEach(async () => {
    await cleanupTempDir(baseDir);
  });

  it('tolerates a half-written ready row that completes during the reread window', async () => {
    const input = makeInput();
    const winnerTaskId = makeFullTaskId('00000000-0000-0000-0000-0000000000cc');
    await fs.ensureDir(READY_DIR);
    // winner row 内容在盘上已完整；loser 首次读取落在在途写入窗口（空串）
    await fs.writeAtomic(`${READY_DIR}/${input.contractId}.json`, JSON.stringify({
      schema_version: 2,
      contract_id: input.contractId,
      task_id: winnerTaskId,
      target_executor_id: input.targetExecutorId,
      created_at: '2026-03-03T00:00:00.000Z',
    }));

    class PartialRowFs extends NodeFileSystem {
      private servedPartial = false;
      override async read(p: string): Promise<string> {
        if (!this.servedPartial && p.startsWith(READY_DIR)) {
          this.servedPartial = true;
          return '';
        }
        return super.read(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new PartialRowFs({ baseDir }), audit: audit.audit });
    const result = await raceStore.ensure(input);

    // 退让内读到完整 row → replay winner 身份，不生成新 task id、不误判 corrupt
    expect(result.taskId).toBe(winnerTaskId);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT)).toEqual([]);
  });

  it('creator ready row 写入暂停（路径已发布、内容未落笔）时 loser ensure 收敛同一身份', async () => {
    const input = makeInput();
    const winnerTaskId = makeFullTaskId('00000000-0000-0000-0000-0000000000a1');
    let release!: () => void;
    let opened!: () => void;
    let loserSawPartial!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const pathPublished = new Promise<void>((r) => { opened = r; });
    const partialSeen = new Promise<void>((r) => { loserSawPartial = r; });

    // fd 级屏障（z-row-probe 场景）：O_EXCL 先发布路径，内容写入被暂停
    class HeldRowFs extends NodeFileSystem {
      private armed = true;
      partialReads = 0;
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (this.armed && p.startsWith(`${READY_DIR}/`)) {
          this.armed = false;
          const fd = await fsp.open(path.join(baseDir, p), 'wx');
          opened();
          await held;
          try {
            await fd.writeFile(content);
            await fd.sync();
          } finally {
            await fd.close();
          }
          return;
        }
        return super.writeExclusive(p, content);
      }
      override async read(p: string): Promise<string> {
        const out = await super.read(p);
        if (!this.armed && p.startsWith(`${READY_DIR}/`) && out === '') {
          this.partialReads += 1;
          if (this.partialReads >= 2) loserSawPartial();
        }
        return out;
      }
    }

    const heldFs = new HeldRowFs({ baseDir });
    const winnerStore = new RetrospectiveStore({
      fs: heldFs,
      audit: audit.audit,
      generateTaskId: () => winnerTaskId,
    });
    // loser 共享 rigged fs（读计数在 rig 上）；writeExclusive rig 已 disarmed，
    // loser 若走到 claim/row 写路径一律直通
    const loserStore = new RetrospectiveStore({ fs: heldFs, audit: audit.audit });

    // 屏障放行兜底（命名常量，playbook §零容忍立法）：远大于 loser 稳定读预算
    // （ROW_STABLE_READ_ATTEMPTS 8 × 5ms 退让 + exists/claim 开销）与 CI 调度抖动，
    // 仅防测试悬挂——正常路径由 partialSeen（loser 亲历 ≥2 次半写）先行放行
    const BARRIER_RELEASE_FALLBACK_MS = 5_000;

    const winner = winnerStore.ensure(input);
    await pathPublished; // winner 已发布 ready 路径、内容被暂停
    const loser = loserStore.ensure(input);
    // 等 loser 确实读到过半写内容（确定性交错证明），再放行 winner 落笔
    await Promise.race([
      partialSeen,
      new Promise<void>((r) => { setTimeout(r, BARRIER_RELEASE_FALLBACK_MS); }),
    ]);
    release();

    const [w, l] = await Promise.all([winner, loser]);
    expect(heldFs.partialReads).toBeGreaterThanOrEqual(2); // loser 亲历半写窗口
    expect(w.taskId).toBe(winnerTaskId);
    expect(l.taskId).toBe(winnerTaskId); // 同一身份，绝不生成第二身份

    expect(await fs.list(READY_DIR, { includeDirs: false })).toHaveLength(1);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT)).toEqual([]);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toHaveLength(1);
  });

  it('永久半写 ready row 超预算仍 fail-closed：不覆盖、audit corrupt、证据原样保留', async () => {
    const input = makeInput();
    await store.ensureDirs();
    const rel = `${READY_DIR}/${input.contractId}.json`;
    const partial = '{"schema_version":2,"contract_id":"truncated';
    await fs.writeExclusive(rel, partial); // 崩溃半写现场：路径在、内容永远不完整

    await expect(store.ensure(input)).rejects.toThrow(/exists but is corrupt/);

    // 证据原样保留；不生成新身份、不登记 committed
    expect(await fs.read(rel)).toBe(partial);
    const corrupt = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_CORRUPT);
    expect(corrupt.some(e => e.includes('reason=register_existing_corrupt'))).toBe(true);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_REGISTRATION_COMMITTED)).toEqual([]);
  });

});

describe('RetrospectiveStore claim identity binding (Phase 1908 Step C)', () => {
  let baseDir: string;
  let fs: FileSystem;
  let audit: ReturnType<typeof makeAudit>;
  let store: RetrospectiveStore;

  beforeEach(async () => {
    baseDir = await createTempDir('retro-claim-binding-');
    mkdirSync(baseDir, { recursive: true });
    fs = createNoFsyncFileSystem(baseDir);
    audit = makeAudit();
    store = new RetrospectiveStore({ fs, audit: audit.audit });
  });

  afterEach(async () => {
    await cleanupTempDir(baseDir);
  });

  function writeClaim(contractId: string, overrides: Record<string, unknown>): Promise<void> {
    return fs.writeAtomic(`${CLAIMS_DIR}/${contractId}.json`, JSON.stringify({
      schema_version: 1,
      contract_id: contractId,
      task_id: '00000000-0000-0000-0000-000000000011',
      target_executor_id: 'claw-a',
      created_at: '2026-01-01T00:00:00.000Z',
      ...overrides,
    }));
  }

  function writeReadyRow(contractId: string, overrides: Record<string, unknown>): Promise<void> {
    return fs.writeAtomic(`${READY_DIR}/${contractId}.json`, JSON.stringify({
      schema_version: 2,
      contract_id: contractId,
      task_id: '00000000-0000-0000-0000-000000000011',
      target_executor_id: 'claw-a',
      created_at: '2026-01-01T00:00:00.000Z',
      ...overrides,
    }));
  }

  it('fails closed when claim content contract_id disagrees with the claim path key', async () => {
    const input = makeInput();
    // 路径 A 的 claim 携带 contract B 的内容 —— 不得被接受为 A 的身份
    await writeClaim(input.contractId, { contract_id: 'contract-other' });

    await expect(store.ensure(input)).rejects.toThrow(/indeterminate/);

    for (const dir of [READY_DIR, DISPATCHING_DIR, SUBMITTED_DIR]) {
      expect(existsSync(path.join(baseDir, `${dir}/${input.contractId}.json`))).toBe(false);
    }
    const readFailed = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_READ_FAILED);
    expect(readFailed.some(e => e.includes('reason=ensure_claim_indeterminate'))).toBe(true);
  });

  it('fails closed when claim and row disagree on executor', async () => {
    const input = makeInput({ targetExecutorId: 'claw-b' });
    await writeClaim(input.contractId, { target_executor_id: 'claw-a' });
    await writeReadyRow(input.contractId, { target_executor_id: 'claw-b' });

    await expect(store.ensure(input)).rejects.toThrow(/claim\/row identity mismatch/);

    const conflicts = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_STORE_REGISTRATION_CONFLICT);
    expect(conflicts.some(e => e.includes('reason=claim_row_identity_mismatch'))).toBe(true);
  });

  it('fails closed when claim and row disagree on created_at', async () => {
    const input = makeInput();
    await writeClaim(input.contractId, { created_at: '2026-01-01T00:00:00.000Z' });
    await writeReadyRow(input.contractId, { created_at: '2026-06-06T00:00:00.000Z' });

    await expect(store.ensure(input)).rejects.toThrow(/claim\/row identity mismatch/);
  });

  it('claim-only rebuild refuses a claim whose executor differs from the ensure input', async () => {
    const input = makeInput({ targetExecutorId: 'claw-b' });
    // claim 已提交（executor claw-a）、row 从未发布；不同 executor 的重试不得接受该身份
    await writeClaim(input.contractId, { target_executor_id: 'claw-a' });

    await expect(store.ensure(input)).rejects.toThrow(/registration conflict/);
    expect(existsSync(path.join(baseDir, `${READY_DIR}/${input.contractId}.json`))).toBe(false);
  });

  it('legacy backfill fails closed when a concurrent claim carries a different task identity', async () => {
    const input = makeInput();
    await writeReadyRow(input.contractId, {});

    // 并发补建竞赛：loser 的 marker mkdir 之前 winner 写入异身份 final claim
    class BackfillRaceFs extends NodeFileSystem {
      private armed = true;
      override mkdirExclusiveSync(p: string): string {
        if (this.armed && p === `${CLAIMS_DIR}/${input.contractId}.creating`) {
          this.armed = false;
          writeFileSync(path.join(baseDir, `${CLAIMS_DIR}/${input.contractId}.json`), JSON.stringify({
            schema_version: 1,
            contract_id: input.contractId,
            task_id: '00000000-0000-0000-0000-000000000099',
            target_executor_id: input.targetExecutorId,
            created_at: '2026-01-01T00:00:00.000Z',
          }));
        }
        return super.mkdirExclusiveSync(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new BackfillRaceFs({ baseDir }), audit: audit.audit });
    await expect(raceStore.ensure(input)).rejects.toThrow(/claim\/row identity mismatch/);

    // 保留证据：原 row 与 winner claim 均不被覆盖
    const row = JSON.parse(await fs.read(`${READY_DIR}/${input.contractId}.json`));
    expect(row.task_id).toBe('00000000-0000-0000-0000-000000000011');
    const claim = JSON.parse(await fs.read(`${CLAIMS_DIR}/${input.contractId}.json`));
    expect(claim.task_id).toBe('00000000-0000-0000-0000-000000000099');
  });

});


describe('RetrospectiveStore markSubmitted concurrency (Phase 1912 Step F)', () => {
  let baseDir: string;
  let fs: FileSystem;
  let audit: ReturnType<typeof makeAudit>;
  let store: RetrospectiveStore;

  beforeEach(async () => {
    baseDir = await createTempDir('retro-store-submit-race-');
    mkdirSync(baseDir, { recursive: true });
    fs = createNoFsyncFileSystem(baseDir);
    audit = makeAudit();
    store = new RetrospectiveStore({ fs, audit: audit.audit });
  });

  afterEach(async () => {
    await cleanupTempDir(baseDir);
  });

  it('concurrent double markSubmitted: exactly one moves, the other converges without error', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);

    const outcomes = await Promise.all([
      store.markSubmitted(input.contractId),
      store.markSubmitted(input.contractId),
    ]);

    expect([...outcomes].sort()).toEqual(['already_submitted', 'submitted']);
    expect(existsSync(path.join(baseDir, `${DISPATCHING_DIR}/${input.contractId}.json`))).toBe(false);
    expect(existsSync(path.join(baseDir, `${SUBMITTED_DIR}/${input.contractId}.json`))).toBe(true);

    const failedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED_FAILED);
    expect(failedEvents).toHaveLength(0);
  });

  it('markSubmitted is idempotent: second call returns already_submitted', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);

    expect(await store.markSubmitted(input.contractId)).toBe('submitted');
    expect(await store.markSubmitted(input.contractId)).toBe('already_submitted');

    const submittedFiles = await fs.list(SUBMITTED_DIR, { includeDirs: false });
    expect(submittedFiles).toHaveLength(1);
  });

  it('converges to already_submitted when a winner moves the same row mid-flight', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);

    // winner 在 loser 的 move 系统调用前把同一 row move 到 submitted；
    // loser 的 move 吃 ENOENT，重读 submitted 命中同一事实 → 收敛。
    class WinnerMovedFirstFs extends NodeFileSystem {
      private armed = true;
      override async move(from: string, to: string): Promise<void> {
        if (this.armed && from.startsWith(DISPATCHING_DIR) && to.startsWith(SUBMITTED_DIR)) {
          this.armed = false;
          await super.move(from, to);
        }
        return super.move(from, to);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new WinnerMovedFirstFs({ baseDir }), audit: audit.audit });
    const outcome = await raceStore.markSubmitted(input.contractId);

    expect(outcome).toBe('already_submitted');
    expect(existsSync(path.join(baseDir, `${SUBMITTED_DIR}/${input.contractId}.json`))).toBe(true);

    const convergedEvents = audit.events.filter(
      e => e[0] === RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED && e.includes('converged=already_submitted'),
    );
    expect(convergedEvents).toHaveLength(1);
    const failedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED_FAILED);
    expect(failedEvents).toHaveLength(0);
  });

  it('retries once when the row is still dispatching after a transient move ENOENT', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);

    // 瞬态 ENOENT：源文件仍在 dispatching，第一次 move 假失败，重试成功。
    class TransientEnoentFs extends NodeFileSystem {
      private armed = true;
      override async move(from: string, to: string): Promise<void> {
        if (this.armed && from.startsWith(DISPATCHING_DIR) && to.startsWith(SUBMITTED_DIR)) {
          this.armed = false;
          const err = new Error('no such file or directory') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return super.move(from, to);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new TransientEnoentFs({ baseDir }), audit: audit.audit });
    const outcome = await raceStore.markSubmitted(input.contractId);

    expect(outcome).toBe('submitted');
    expect(existsSync(path.join(baseDir, `${SUBMITTED_DIR}/${input.contractId}.json`))).toBe(true);
    const failedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED_FAILED);
    expect(failedEvents).toHaveLength(0);
  });

  it('fails closed with evidence when the row vanishes from both states', async () => {
    const input = makeInput();
    await store.ensure(input);
    await store.beginDispatch(input.contractId);

    // row 在 move 窗口内彻底消失（外部删除、两态皆无）→ 未知事实 fail-closed。
    class VanishingRowFs extends NodeFileSystem {
      private armed = true;
      override async move(from: string, to: string): Promise<void> {
        if (this.armed && from.startsWith(DISPATCHING_DIR) && to.startsWith(SUBMITTED_DIR)) {
          this.armed = false;
          await super.delete(from);
        }
        return super.move(from, to);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new VanishingRowFs({ baseDir }), audit: audit.audit });
    await expect(raceStore.markSubmitted(input.contractId)).rejects.toThrow(/row vanished/);

    const failedEvents = audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_DISPATCH_SUBMITTED_FAILED);
    expect(failedEvents).toHaveLength(1);
  });

  it('still throws when no row exists in any state', async () => {
    const input = makeInput();
    await expect(store.markSubmitted(input.contractId)).rejects.toThrow(/no dispatching row/);
  });
});


describe('RetrospectiveStore archived orphan outcomes (Phase 2185)', () => {
  let baseDir: string;
  let fs: FileSystem;
  let audit: ReturnType<typeof makeAudit>;
  let store: RetrospectiveStore;

  beforeEach(async () => {
    baseDir = await createTempDir('retro-orphan-store-');
    mkdirSync(baseDir, { recursive: true });
    fs = createNoFsyncFileSystem(baseDir);
    audit = makeAudit();
    store = new RetrospectiveStore({ fs, audit: audit.audit });
  });

  afterEach(async () => {
    await cleanupTempDir(baseDir);
  });

  async function makeDispatchingItem(contractId = makeContractId('onboarding')) {
    const input = { contractId, targetExecutorId: 'claw-a' };
    const identity = await store.ensure(input);
    expect(await store.beginDispatch(contractId)).toBe('acquired');
    const item = await store.readDispatching(contractId);
    expect(item).not.toBeNull();
    return { item: item!, identity };
  }

  const evidence = {
    archivePath: 'contract/archive/completed/onboarding',
    completedAt: '2026-11-17T01:00:00.000Z',
  };

  it('commits outcome before preserving the row in retired and replays without duplicate audit', async () => {
    const { item } = await makeDispatchingItem();
    const originalBytes = await fs.read(`${DISPATCHING_DIR}/onboarding.json`);

    const first = await store.retireArchivedOrphan(item, evidence);
    expect(first.kind).toBe('retired_archived');
    expect(await fs.exists(`${DISPATCHING_DIR}/onboarding.json`)).toBe(false);
    expect(await fs.read(`${RETIRED_DIR}/onboarding.json`)).toBe(originalBytes);

    const outcome = await store.readOrphanOutcome(item.contract_id);
    expect(outcome).toMatchObject({
      outcome: 'retired_archived',
      contract_id: item.contract_id,
      contract_ref: 'contract/archive/completed/onboarding/contract.yaml',
      archive_path: evidence.archivePath,
      completed_at: evidence.completedAt,
      dispatching_bytes: originalBytes,
      observation_source: 'contract_terminal_fact',
    });
    expect(outcome!.dispatching_sha256).toMatch(/^[a-f0-9]{64}$/);

    const second = await store.retireArchivedOrphan(item, evidence);
    expect(second.kind).toBe('already_retired');
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_ORPHAN_ARCHIVED)).toHaveLength(1);
  });

  it('keeps dispatching untouched when outcome publication fails', async () => {
    const { item } = await makeDispatchingItem();
    const outcomePath = `${ORPHAN_OUTCOMES_DIR}/onboarding.json`;
    class OutcomeFailureFs extends NodeFileSystem {
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (p === outcomePath) throw new Error('injected outcome failure');
        return super.writeExclusive(p, content);
      }
    }
    const failing = new RetrospectiveStore({ fs: new OutcomeFailureFs({ baseDir }), audit: audit.audit });

    await expect(failing.retireArchivedOrphan(item, evidence)).rejects.toThrow('injected outcome failure');
    expect(await fs.exists(`${DISPATCHING_DIR}/onboarding.json`)).toBe(true);
    expect(await fs.exists(`${RETIRED_DIR}/onboarding.json`)).toBe(false);
    expect(await fs.exists(outcomePath)).toBe(false);
  });

  it('replays a committed outcome after a move interruption without changing its evidence', async () => {
    const { item } = await makeDispatchingItem();
    class MoveFailureFs extends NodeFileSystem {
      override async move(from: string, to: string): Promise<void> {
        if (from === `${DISPATCHING_DIR}/onboarding.json` && to === `${RETIRED_DIR}/onboarding.json`) {
          throw new Error('injected move interruption');
        }
        return super.move(from, to);
      }
    }
    const interrupted = new RetrospectiveStore({ fs: new MoveFailureFs({ baseDir }), audit: audit.audit });
    await expect(interrupted.retireArchivedOrphan(item, evidence)).rejects.toThrow('injected move interruption');

    const outcomePath = `${ORPHAN_OUTCOMES_DIR}/onboarding.json`;
    const committedBytes = await fs.read(outcomePath);
    expect(await fs.exists(`${DISPATCHING_DIR}/onboarding.json`)).toBe(true);
    expect(await fs.exists(`${RETIRED_DIR}/onboarding.json`)).toBe(false);

    const retry = await store.retireArchivedOrphan(item, evidence);
    expect(retry.kind).toBe('retired_archived');
    expect(await fs.read(outcomePath)).toBe(committedBytes);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_ORPHAN_ARCHIVED)).toHaveLength(1);
  });

  it('concurrent retirement commits one outcome, one retired row and one audit', async () => {
    const { item } = await makeDispatchingItem();
    const other = new RetrospectiveStore({ fs, audit: audit.audit });

    const results = await Promise.all([
      store.retireArchivedOrphan(item, evidence),
      other.retireArchivedOrphan(item, evidence),
    ]);
    expect(results.map(r => r.kind).sort()).toEqual(['already_retired', 'retired_archived']);
    expect(await fs.list(RETIRED_DIR, { includeDirs: false })).toHaveLength(1);
    expect(await fs.list(ORPHAN_OUTCOMES_DIR, { includeDirs: false })).toHaveLength(1);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_ORPHAN_ARCHIVED)).toHaveLength(1);
  });

  it('converges when an EEXIST loser reads the winner outcome during its half-write window', async () => {
    const { item } = await makeDispatchingItem();
    const outcomePath = `${ORPHAN_OUTCOMES_DIR}/onboarding.json`;
    let release!: () => void;
    let opened!: () => void;
    let loserSawPartial!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const pathPublished = new Promise<void>((resolve) => { opened = resolve; });
    const partialSeen = new Promise<void>((resolve) => { loserSawPartial = resolve; });

    // O_EXCL 已创建空 outcome，但 winner 的 writeFile/sync 被确定性暂停。
    class HeldOutcomeFs extends NodeFileSystem {
      private armed = true;
      partialReads = 0;
      override async writeExclusive(p: string, content: string): Promise<void> {
        if (this.armed && p === outcomePath) {
          this.armed = false;
          const fd = await fsp.open(path.join(baseDir, p), 'wx');
          opened();
          await held;
          try {
            await fd.writeFile(content);
            await fd.sync();
          } finally {
            await fd.close();
          }
          return;
        }
        return super.writeExclusive(p, content);
      }
      override async read(p: string): Promise<string> {
        const out = await super.read(p);
        if (!this.armed && p === outcomePath && out === '') {
          this.partialReads += 1;
          loserSawPartial();
        }
        return out;
      }
    }

    const heldFs = new HeldOutcomeFs({ baseDir });
    const winnerStore = new RetrospectiveStore({ fs: heldFs, audit: audit.audit });
    const loserStore = new RetrospectiveStore({ fs: heldFs, audit: audit.audit });
    const BARRIER_RELEASE_FALLBACK_MS = 5_000;

    const winner = winnerStore.retireArchivedOrphan(item, evidence);
    await pathPublished;
    const loser = loserStore.retireArchivedOrphan(item, evidence);
    await Promise.race([
      partialSeen,
      new Promise<void>((resolve) => { setTimeout(resolve, BARRIER_RELEASE_FALLBACK_MS); }),
    ]);
    release();

    const results = await Promise.all([winner, loser]);
    expect(heldFs.partialReads).toBeGreaterThanOrEqual(1);
    expect(results.map(r => r.kind).sort()).toEqual(['already_retired', 'retired_archived']);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_ORPHAN_ARCHIVED)).toHaveLength(1);
    expect(await fs.list(RETIRED_DIR, { includeDirs: false })).toHaveLength(1);
    expect(await fs.list(ORPHAN_OUTCOMES_DIR, { includeDirs: false })).toHaveLength(1);
  });

  it('converges when the winner moves dispatching to retired between the two exists checks', async () => {
    const { item } = await makeDispatchingItem();
    const dispatchingPath = `${DISPATCHING_DIR}/onboarding.json`;
    const concurrentWinner = new RetrospectiveStore({ fs, audit: audit.audit });

    class MoveBetweenExistsFs extends NodeFileSystem {
      private armed = true;
      override async exists(p: string): Promise<boolean> {
        if (this.armed && p === dispatchingPath) {
          const existed = await super.exists(p);
          if (existed) {
            this.armed = false;
            // 源状态已观察为 true，但在结果返回前由并发 winner 完成提交和 move。
            await concurrentWinner.retireArchivedOrphan(item, evidence);
          }
          return existed;
        }
        return super.exists(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new MoveBetweenExistsFs({ baseDir }), audit: audit.audit });
    const result = await raceStore.retireArchivedOrphan(item, evidence);

    expect(result.kind).toBe('already_retired');
    expect(await fs.exists(dispatchingPath)).toBe(false);
    expect(await fs.exists(`${RETIRED_DIR}/onboarding.json`)).toBe(true);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_ORPHAN_ARCHIVED)).toHaveLength(1);
  });

  it('converges when the winner moves dispatching to retired immediately before the dispatching read', async () => {
    const { item } = await makeDispatchingItem();
    const dispatchingPath = `${DISPATCHING_DIR}/onboarding.json`;
    const concurrentWinner = new RetrospectiveStore({ fs, audit: audit.audit });

    class MoveBeforeReadFs extends NodeFileSystem {
      private armed = true;
      override async read(p: string): Promise<string> {
        if (this.armed && p === dispatchingPath) {
          this.armed = false;
          await concurrentWinner.retireArchivedOrphan(item, evidence);
        }
        return super.read(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new MoveBeforeReadFs({ baseDir }), audit: audit.audit });
    const result = await raceStore.retireArchivedOrphan(item, evidence);

    expect(result.kind).toBe('already_retired');
    expect(await fs.exists(dispatchingPath)).toBe(false);
    expect(await fs.exists(`${RETIRED_DIR}/onboarding.json`)).toBe(true);
    expect(audit.events.filter(e => e[0] === RETRO_AUDIT_EVENTS.RETRO_ORPHAN_ARCHIVED)).toHaveLength(1);
  });

  it('still fails closed when dispatching and retired genuinely coexist', async () => {
    const { item } = await makeDispatchingItem();
    const dispatchingPath = `${DISPATCHING_DIR}/onboarding.json`;
    const retiredPath = `${RETIRED_DIR}/onboarding.json`;
    await fs.ensureDir(RETIRED_DIR);
    await fs.writeAtomic(retiredPath, await fs.read(dispatchingPath));

    await expect(store.retireArchivedOrphan(item, evidence)).rejects.toThrow(/exists in both dispatching and retired/);
    expect(await fs.exists(dispatchingPath)).toBe(true);
    expect(await fs.exists(retiredPath)).toBe(true);
  });

  it('still fails closed when an existing outcome remains permanently corrupt', async () => {
    const { item } = await makeDispatchingItem();
    const outcomePath = `${ORPHAN_OUTCOMES_DIR}/onboarding.json`;
    await fs.ensureDir(ORPHAN_OUTCOMES_DIR);
    await fs.writeAtomic(outcomePath, 'not-json');

    await expect(store.retireArchivedOrphan(item, evidence)).rejects.toThrow(/is corrupt/);
    expect(await fs.read(outcomePath)).toBe('not-json');
    expect(await fs.exists(`${DISPATCHING_DIR}/onboarding.json`)).toBe(true);
    expect(await fs.exists(`${RETIRED_DIR}/onboarding.json`)).toBe(false);
  });

  it('still fails closed when dispatching vanishes without a retired row', async () => {
    const { item } = await makeDispatchingItem();
    const dispatchingPath = `${DISPATCHING_DIR}/onboarding.json`;

    class DeleteBeforeReadFs extends NodeFileSystem {
      private armed = true;
      override async read(p: string): Promise<string> {
        if (this.armed && p === dispatchingPath) {
          this.armed = false;
          await super.delete(p);
        }
        return super.read(p);
      }
    }

    const raceStore = new RetrospectiveStore({ fs: new DeleteBeforeReadFs({ baseDir }), audit: audit.audit });
    await expect(raceStore.retireArchivedOrphan(item, evidence)).rejects.toThrow(/File not found/);
    expect(await fs.exists(dispatchingPath)).toBe(false);
    expect(await fs.exists(`${RETIRED_DIR}/onboarding.json`)).toBe(false);
  });
});
