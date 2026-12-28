/**
 * Phase 442 (review N3-C-H1 / R2-C-N1): InboxReader markMisrouted +
 * misrouted/ dir lifecycle reverse tests.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { createInboxWriter, createInboxReader, InboxReader, InboxWriter, MESSAGING_WRITER_LIMITS_DEFAULT } from '../../../src/foundation/messaging/index.js';

import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, createAuditReader, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { MESSAGING_AUDIT_EVENTS } from '../../../src/foundation/messaging/audit-events.js';

import { InboxMoveFailed } from '../../../src/foundation/messaging/errors.js';

describe('InboxReader markMisrouted (phase 442)', () => {
  let testDir: string;
  let nfs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let reader: InboxReader;
  let writer: InboxWriter;

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    testDir = path.join(tmpdir(), `inbox-misrouted-${randomUUID()}`);
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
    await fs.mkdir(testDir, { recursive: true });
    nfs = new NodeFileSystem({ baseDir: testDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(testDir, '_audit') });
    const audit = createAuditWriter(auditFs, 'audit.tsv');
    writer = createInboxWriter(nfs, '.', audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    reader = createInboxReader(nfs, audit, testDir);
    await reader.init();
  });

  async function readAudit(): Promise<AuditRecord[]> {
    const rows: AuditRecord[] = [];
    for await (const rec of createAuditReader(auditFs, 'audit.tsv').read()) rows.push(rec);
    return rows;
  }

  afterEach(async () => {
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => { /* silent: cleanup */ });
  });

  async function writeMsg(id: string, to: string, body: string) {
    await writer.write({
      id,
      type: 'message',
      from: 'sender',
      to,
      content: body,
      priority: 'normal',
      timestamp: new Date().toISOString(),
    });
  }

  // ─── Case 1: init creates misrouted/ subdir ──────────────────────────────
  // @verifies Messaging-MISROUTE
  it('init() creates misrouted/ subdirectory', async () => {
    const misroutedStat = await fs.stat(path.join(testDir, 'inbox', 'misrouted')).catch(() => null);
    expect(misroutedStat).not.toBeNull();
    expect(misroutedStat!.isDirectory()).toBe(true);
  });

  // ─── Case 2: markMisrouted moves inflight → misrouted + audit ───────────
  // @verifies Messaging-MISROUTE
  it('markMisrouted moves inflight file to misrouted/ and emits INBOX_MISROUTED', async () => {
    await writeMsg('msg-1', 'other-claw', 'hello');
    const { handles } = await reader.drainAndDeliver();
    expect(handles).toHaveLength(1);

    await reader.markMisrouted(handles[0]);

    const inflightFiles = await fs.readdir(path.join(testDir, 'inbox', 'inflight'));
    expect(inflightFiles.filter(f => f.endsWith('.md'))).toHaveLength(0);

    const misroutedFiles = await fs.readdir(path.join(testDir, 'inbox', 'misrouted'));
    expect(misroutedFiles).toHaveLength(1);
    expect(misroutedFiles[0]).toMatch(/^\d+_[a-f0-9]{8}_.+\.md$/);

    const misroutedAudit = (await readAudit()).filter(c => c.type === MESSAGING_AUDIT_EVENTS.INBOX_MISROUTED);
    expect(misroutedAudit).toHaveLength(1);
    expect(misroutedAudit[0].cols.some(c => c.startsWith('file='))).toBe(true);
  });

  // ─── Case 3: markMisrouted move failure throws InboxMoveFailed + audit ──
  // @verifies Messaging-MISROUTE
  it('markMisrouted throws InboxMoveFailed when fs.move fails, emits INBOX_MOVE_FAILED with op=misrouted', async () => {
    await writeMsg('msg-1', 'other-claw', 'hello');
    const { handles } = await reader.drainAndDeliver();

    // Inject failure: rm the misrouted dir so move target dir disappears
    await fs.rm(path.join(testDir, 'inbox', 'misrouted'), { recursive: true, force: true });
    // Also rm the file from inflight so source missing — simulates concurrent disappearance
    await fs.rm(handles[0].filePath, { force: true });

    await expect(reader.markMisrouted(handles[0])).rejects.toBeInstanceOf(InboxMoveFailed);

    const moveFailedAudit = (await readAudit()).filter(c => c.type === MESSAGING_AUDIT_EVENTS.INBOX_MOVE_FAILED);
    expect(moveFailedAudit.length).toBeGreaterThanOrEqual(1);
    const misroutedOp = moveFailedAudit.find(c => c.cols.some(col => col === 'op=misrouted'));
    expect(misroutedOp).toBeDefined();
  });
});
