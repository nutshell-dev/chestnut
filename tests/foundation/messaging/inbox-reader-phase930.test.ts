import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import {
  createInboxWriter,
  createInboxReader,
  InboxReader,
  InboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
} from '../../../src/foundation/messaging/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { MESSAGING_AUDIT_EVENTS } from '../../../src/foundation/messaging/audit-events.js';
import { CLAIM_STALE_THRESHOLD_MS } from '../../../src/foundation/messaging/claim-observation-store.js';
import { getProcessStartTime } from '../../../src/foundation/process-exec/process-starttime.js';
import type { InboxHandle } from '../../../src/foundation/messaging/types.js';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const LEGACY_START_TIME = 'Mon Jan 01 00:00:00 2020';

// @verifies Messaging-V0
// @verifies Messaging-LEASE
describe('InboxReader phase 930', () => {
  let testDir: string;
  let nfs: FileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let reader: InboxReader;
  let writer: InboxWriter;

  beforeEach(async () => {
    testDir = await createTrackedTempDir('inbox-p930-');
    nfs = createNoFsyncFileSystem(testDir);
    auditFs = new NodeFileSystem({ baseDir: path.join(testDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    writer = createInboxWriter(nfs, '.', audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    reader = createInboxReader(nfs, audit, testDir);
    await reader.init();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await audit.disposeWithOutcome();
    await cleanupTempDir(testDir);
  });

  async function readAuditEvents(): Promise<AuditRecord[]> {
    const auditReader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const events: AuditRecord[] = [];
      for await (const event of auditReader.read()) events.push(event);
      return events;
    } finally {
      auditReader.close();
    }
  }

  async function writeMsg(id: string, body: string) {
    await writer.write({
      id,
      type: 'message',
      from: 'sender',
      to: 'claw',
      content: body,
      priority: 'normal',
      timestamp: new Date().toISOString(),
    });
  }

  async function movePendingToInflight(rawName: (originalName: string) => string) {
    const pendingDir = path.join(testDir, 'inbox/pending');
    const inflightDir = path.join(testDir, 'inbox/inflight');
    const originalName = (await fsAsync.readdir(pendingDir)).find(name => name.endsWith('.md'))!;
    const inflightPath = path.join(inflightDir, rawName(originalName));
    await fsAsync.rename(path.join(pendingDir, originalName), inflightPath);
    return { pendingDir, inflightDir, originalName, inflightPath };
  }

  it('rejects forged handle with path traversal', async () => {
    const forged = { filePath: '../../../etc/passwd', originalFileName: 'test.md' } as InboxHandle;
    await expect(reader.ack(forged)).rejects.toThrow(/traversal/i);
    await expect(reader.nack(forged)).rejects.toThrow(/traversal/i);
    await expect(reader.markMisrouted(forged)).rejects.toThrow(/traversal/i);
  });

  it('does not reclaim inflight with a live PID and current nonzero startTime', async () => {
    await writeMsg('msg-1', 'hello');
    const startTime = getProcessStartTime(process.pid);
    const startTimeHex = startTime ? Buffer.from(startTime).toString('hex') : '0';
    const claim = await movePendingToInflight(originalName => `${process.pid}_${startTimeHex}_${originalName}`);

    await createInboxReader(nfs, audit, testDir).init();

    expect((await fsAsync.readdir(claim.pendingDir)).filter(name => name.endsWith('.md'))).toHaveLength(0);
    expect(await fsAsync.readdir(claim.inflightDir)).toHaveLength(1);
    const events = await readAuditEvents();
    expect(events.some(event => event.type === MESSAGING_AUDIT_EVENTS.INBOX_RECONCILE)).toBe(false);
  });

  it('does not reclaim an over-age live v0 claim with a nonzero legacy startTime', async () => {
    await writeMsg('msg-old-start', 'hello');
    const startTimeHex = Buffer.from(LEGACY_START_TIME).toString('hex');
    const claim = await movePendingToInflight(originalName => `${process.pid}_${startTimeHex}_${originalName}`);
    const oldMtime = new Date(Date.now() - CLAIM_STALE_THRESHOLD_MS * 2);
    await fsAsync.utimes(claim.inflightPath, oldMtime, oldMtime);

    await createInboxReader(nfs, audit, testDir).init();

    expect((await fsAsync.readdir(claim.pendingDir)).filter(name => name.endsWith('.md'))).toHaveLength(0);
    expect((await fsAsync.readdir(claim.inflightDir)).filter(name => name.endsWith('.md'))).toEqual([
      path.basename(claim.inflightPath),
    ]);
    const events = await readAuditEvents();
    expect(events.some(event => event.type === MESSAGING_AUDIT_EVENTS.INBOX_RECONCILE)).toBe(false);
  });

  it('retains inflight when startTime=0 and the live v0 owner is identity-unverifiable', async () => {
    await writeMsg('msg-1', 'hello');
    const claim = await movePendingToInflight(originalName => `${process.pid}_0_${originalName}`);
    const oldMtime = new Date(Date.now() - CLAIM_STALE_THRESHOLD_MS * 2);
    await fsAsync.utimes(claim.inflightPath, oldMtime, oldMtime);

    await createInboxReader(nfs, audit, testDir).init();

    expect((await fsAsync.readdir(claim.pendingDir)).filter(name => name.endsWith('.md'))).toHaveLength(0);
    expect((await fsAsync.readdir(claim.inflightDir)).filter(name => name.endsWith('.md'))).toEqual([
      path.basename(claim.inflightPath),
    ]);
  });

  it('keeps inflight when startTime=0 but the mtime lease has not expired', async () => {
    await writeMsg('msg-1', 'hello');
    const claim = await movePendingToInflight(originalName => `${process.pid}_0_${originalName}`);
    const recentMtime = new Date();
    await fsAsync.utimes(claim.inflightPath, recentMtime, recentMtime);

    await createInboxReader(nfs, audit, testDir).init();

    expect((await fsAsync.readdir(claim.pendingDir)).filter(name => name.endsWith('.md'))).toHaveLength(0);
    expect(await fsAsync.readdir(claim.inflightDir)).toHaveLength(1);
  });

  it('reclaims a recent dead-PID startTime=0 claim before drain and delivers it', async () => {
    await writeMsg('msg-dead-drain', 'hello');
    await movePendingToInflight(originalName => `99999999_0_${originalName}`);

    const result = await reader.drainAndDeliver();

    expect(result.kind).toBe('complete');
    expect(result.entries.map(entry => entry.message.id)).toEqual(['msg-dead-drain']);
    expect(result.handles).toHaveLength(1);
    const events = await readAuditEvents();
    expect(events.some(event => event.type === MESSAGING_AUDIT_EVENTS.INBOX_RECONCILE)).toBe(true);
  });

  it('keeps a recent live-PID startTime=0 claim during drain', async () => {
    await writeMsg('msg-live-drain', 'hello');
    const claim = await movePendingToInflight(originalName => `${process.pid}_0_${originalName}`);

    const result = await reader.drainAndDeliver();

    expect(result.kind).toBe('complete');
    expect(result.entries).toHaveLength(0);
    expect(result.handles).toHaveLength(0);
    expect(await fsAsync.readdir(claim.inflightDir)).toHaveLength(1);
    const events = await readAuditEvents();
    expect(events.some(event => event.type === MESSAGING_AUDIT_EVENTS.INBOX_RECONCILE)).toBe(false);
  });

  it.each([
    ['EACCES', 'permission denied'],
    ['ENOSPC', 'no space left'],
  ])('keeps a real pending file on transient %s read error', async (code, message) => {
    await writeMsg(`msg-${code}`, 'hello');
    const readError = Object.assign(new Error(message), { code });
    const read = vi.spyOn(nfs, 'read').mockRejectedValueOnce(readError);

    const { entries, transientErrors } = await reader.drainInbox();

    expect(read.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(entries).toHaveLength(0);
    expect(transientErrors).toBe(1);
    const pendingFiles = (await fsAsync.readdir(path.join(testDir, 'inbox/pending')))
      .filter(name => name.endsWith('.md'));
    expect(pendingFiles).toHaveLength(1);
    const events = await readAuditEvents();
    const failed = events.filter(event => event.type === MESSAGING_AUDIT_EVENTS.INBOX_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0].cols.some(column => column.includes('transient IO error'))).toBe(true);
    expect(failed[0].cols.some(column => column.includes(`error_code=${code}`))).toBe(true);
  });
});
