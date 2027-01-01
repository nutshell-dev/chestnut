import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { createInboxReader } from '../../../src/foundation/messaging/index.js';
import {
  CLAIM_STALE_THRESHOLD_MS,
  ClaimObservationPersistenceError,
  type ClaimRecord,
} from '../../../src/foundation/messaging/claim-observation-store.js';
import type { InboxInitResult } from '../../../src/foundation/messaging/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

function makeErrno(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe('InboxReader.init() InboxInitResult', () => {
  let root: string;
  let pendingDir: string;
  let inflightDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    root = await createTrackedTempDir('inbox-init-result-');
    pendingDir = path.join(root, 'inbox/pending');
    inflightDir = path.join(root, 'inbox/inflight');
    await fsAsync.mkdir(pendingDir, { recursive: true });
    await fsAsync.mkdir(path.join(root, 'inbox/done'), { recursive: true });
    await fsAsync.mkdir(path.join(root, 'inbox/failed'), { recursive: true });
    await fsAsync.mkdir(inflightDir, { recursive: true });
    fs = new NodeFileSystem({ baseDir: root });
    auditFs = new NodeFileSystem({ baseDir: path.join(root, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await audit.disposeWithOutcome();
    await cleanupTempDir(root);
  });

  function makeReader(overrideFs: FileSystem = fs) {
    return createInboxReader(overrideFs, audit, root);
  }

  async function readEvents(): Promise<AuditRecord[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const events: AuditRecord[] = [];
      for await (const event of reader.read()) events.push(event);
      return events;
    } finally {
      reader.close();
    }
  }

  async function stageStaleInflight(leaseName: string, content = 'body'): Promise<string> {
    const sourcePath = path.join(inflightDir, leaseName);
    await fsAsync.writeFile(sourcePath, content);
    const old = new Date(Date.now() - CLAIM_STALE_THRESHOLD_MS * 2);
    await fsAsync.utimes(sourcePath, old, old);
    return sourcePath;
  }

  function wrapFs(overrides: Record<string, unknown>): FileSystem {
    return new Proxy(fs, {
      get(target, prop) {
        if (prop in overrides) return overrides[prop as string];
        return (target as unknown as Record<string, unknown>)[prop as string];
      },
    }) as unknown as FileSystem;
  }

  async function stagedRecoveryRecords(): Promise<ClaimRecord[]> {
    const observationDir = `${pendingDir}-observations`;
    const records: ClaimRecord[] = [];
    for (const entry of await fsAsync.readdir(observationDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const attemptDir = path.join(observationDir, entry.name);
      for (const name of await fsAsync.readdir(attemptDir)) {
        if (!name.endsWith('.json')) continue;
        const record = JSON.parse(await fsAsync.readFile(path.join(attemptDir, name), 'utf8')) as ClaimRecord;
        if (record.event === 'recovery_io') records.push(record);
      }
    }
    return records;
  }

  it('ready: empty inflight → recovered=0', async () => {
    const result = await makeReader().init();
    expect(result).toEqual({ kind: 'ready', recovered: 0 } satisfies InboxInitResult);
  });

  it('ready: stale claim reclaimed → recovered=1, file back in pending', async () => {
    await stageStaleInflight('99999999_0_msg-stale.md');

    const result = await makeReader().init();

    expect(result).toEqual({ kind: 'ready', recovered: 1 } satisfies InboxInitResult);
    expect(await fsAsync.readdir(inflightDir)).toHaveLength(0);
    expect(await fsAsync.readdir(pendingDir)).toContain('msg-stale.md');
    const events = await readEvents();
    expect(events.some(event => event.type === 'inbox_reconcile')).toBe(true);
  });

  it('degraded stage=list: inflight list 失败 → 保留原始 error、无 entry identity', async () => {
    const boom = makeErrno('EACCES', 'permission denied');
    let faultHits = 0;
    const errFs = wrapFs({
      list: async (dir: string) => {
        if (dir === inflightDir) {
          faultHits += 1;
          throw boom;
        }
        return fs.list(dir);
      },
    });

    const result = await makeReader(errFs).init();

    expect(faultHits).toBe(1);
    expect(result.kind).toBe('degraded');
    if (result.kind !== 'degraded') throw new Error('unreachable');
    expect(result.stage).toBe('list');
    expect(result.entry).toBeUndefined();
    expect(result.error).toBe(boom);
    expect(result.recovered).toBe(0);
    const events = await readEvents();
    expect(events.some(event => event.type === 'inbox_list_failed')).toBe(true);
  });

  // @verifies Messaging-RESTART
  it('degraded stage=read: legacy entry stat 失败 → entry identity 保留，其余 entry 继续恢复', async () => {
    const legacyPath = path.join(inflightDir, 'legacy-no-lease.md');
    await fsAsync.writeFile(legacyPath, 'legacy body');
    await stageStaleInflight('99999999_0_msg-ok.md');
    const boom = makeErrno('EACCES', 'stat denied');
    let faultHits = 0;
    const errFs = wrapFs({
      stat: async (targetPath: string) => {
        if (targetPath === legacyPath) {
          faultHits += 1;
          throw boom;
        }
        return fs.stat(targetPath);
      },
    });

    const result = await makeReader(errFs).init();

    expect(faultHits).toBe(1);
    expect(result.kind).toBe('degraded');
    if (result.kind !== 'degraded') throw new Error('unreachable');
    expect(result.stage).toBe('read');
    expect(result.entry).toBe('legacy-no-lease.md');
    expect(result.error).toBe(boom);
    expect(result.recovered).toBe(1);
    expect(await fsAsync.readdir(pendingDir)).toContain('msg-ok.md');
    expect(await fsAsync.readdir(inflightDir)).toContain('legacy-no-lease.md');
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'inbox_move_failed'
      && event.cols.some(column => column.includes('reconcile_stat'))
    )).toBe(true);
  });

  it('degraded stage=move: restore move 失败 → entry 留 inflight/，不伪造 ready', async () => {
    const staged = await stageStaleInflight('99999999_0_msg-move.md');
    const boom = makeErrno('EIO', 'move failed');
    let faultHits = 0;
    const errFs = wrapFs({
      move: async (source: string, target: string) => {
        if (source === staged) {
          faultHits += 1;
          throw boom;
        }
        return fs.move(source, target);
      },
    });

    const result = await makeReader(errFs).init();

    expect(faultHits).toBe(1);
    expect(result.kind).toBe('degraded');
    if (result.kind !== 'degraded') throw new Error('unreachable');
    expect(result.stage).toBe('move');
    expect(result.entry).toBe('99999999_0_msg-move.md');
    expect(result.error).toBe(boom);
    expect(result.recovered).toBe(0);
    expect(await fsAsync.readdir(inflightDir)).toContain('99999999_0_msg-move.md');
    expect(await fsAsync.readdir(pendingDir)).not.toContain('msg-move.md');
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'inbox_move_failed'
      && event.cols.some(column => column.includes('reconcile_pending'))
    )).toBe(true);
  });

  it('degraded 后重试幂等：故障消除后再次 init → ready 且完成恢复', async () => {
    const staged = await stageStaleInflight('99999999_0_msg-retry.md');
    const boom = makeErrno('EIO', 'transient move failure');
    let fail = true;
    let faultHits = 0;
    const errFs = wrapFs({
      move: async (source: string, target: string) => {
        if (fail && source === staged) {
          faultHits += 1;
          throw boom;
        }
        return fs.move(source, target);
      },
    });
    const reader = makeReader(errFs);

    const first = await reader.init();
    expect(first.kind).toBe('degraded');
    fail = false;
    const second = await reader.init();

    expect(faultHits).toBe(1);
    expect(second).toEqual({ kind: 'ready', recovered: 1 } satisfies InboxInitResult);
    expect(await fsAsync.readdir(inflightDir)).toHaveLength(0);
    expect(await fsAsync.readdir(pendingDir)).toContain('msg-retry.md');
  });

  // @verifies Messaging-BARRIER
  it('blocks init on a decision record failure while retaining completed recovery', async () => {
    await stageStaleInflight('99999999_0_msg-first.md', 'first body');
    const secondPath = await stageStaleInflight('99999999_0_msg-second.md', 'second body');
    const writeError = makeErrno('ENOSPC', 'decision observation write failed');
    const realWrite = fs.writeAtomic.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (targetPath, content) => {
      if (content.includes('"event":"decision"') && content.includes('"originalName":"msg-second.md"')) {
        faultHits += 1;
        throw writeError;
      }
      return realWrite(targetPath, content);
    });

    let thrown: unknown;
    try {
      await makeReader().init();
    } catch (error) {
      thrown = error;
    }

    expect(faultHits).toBe(1);
    expect(thrown).toBeInstanceOf(ClaimObservationPersistenceError);
    const failure = thrown as ClaimObservationPersistenceError;
    expect(failure.cause).toBe(writeError);
    expect(failure.pendingRecord).toMatchObject({
      event: 'decision',
      originalName: 'msg-second.md',
      rawName: '99999999_0_msg-second.md',
    });
    expect(await fsAsync.readFile(path.join(pendingDir, 'msg-first.md'), 'utf8')).toBe('first body');
    expect(await fsAsync.readFile(secondPath, 'utf8')).toBe('second body');
    expect(await fsAsync.readdir(pendingDir)).toEqual(['msg-first.md']);
    expect(await fsAsync.readdir(inflightDir)).toEqual(['99999999_0_msg-second.md']);
  });

  it('throws a staging read failure and persists recovery I/O evidence', async () => {
    const stagePath = path.join(pendingDir, '.tmp_deadbeef_staged.md.staging');
    await fsAsync.writeFile(stagePath, 'staged body');
    const readError = makeErrno('EIO', 'staging read failed');
    const realRead = fs.read.bind(fs);
    let faultHits = 0;
    vi.spyOn(fs, 'read').mockImplementation(async targetPath => {
      if (targetPath === stagePath) {
        faultHits += 1;
        throw readError;
      }
      return realRead(targetPath);
    });

    await expect(makeReader().init()).rejects.toBe(readError);

    expect(faultHits).toBe(1);
    const records = await stagedRecoveryRecords();
    expect(records).toHaveLength(1);
    expect(records[0].recovery).toMatchObject({
      operation: 'read',
      stage: 'recover_stage',
      path: stagePath,
      code: 'EIO',
    });
    expect(records[0].rawName).toBe(path.basename(stagePath));
    const events = await readEvents();
    expect(events.some(event =>
      event.type === 'messaging_recovery_io_failed'
      && event.cols.some(column => column.includes(stagePath))
    )).toBe(true);
  });
});
