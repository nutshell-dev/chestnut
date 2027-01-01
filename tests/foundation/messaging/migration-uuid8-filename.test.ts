import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  createInboxWriter,
  createInboxReader,
  createOutboxReader,
  createOutboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
} from '../../../src/foundation/messaging/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { decodeOutbox } from '../../../src/foundation/messaging/codec-outbox.js';
import type { InboxMessage } from '../../../src/foundation/messaging/types.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const UUID_V4_RE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

// @verifies Messaging-OUT-ID
// @verifies Messaging-IN-ID
describe('migration: legacy uuid8 filenames remain readable (Phase 1230)', () => {
  let testDir: string;
  let nfs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    testDir = await createTrackedTempDir('uuid8-migration-');
    nfs = new NodeFileSystem({ baseDir: testDir });
    const auditFs = new NodeFileSystem({ baseDir: path.join(testDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    await audit.disposeWithOutcome();
    await cleanupTempDir(testDir);
  });

  it('inbox reader can read legacy uuid8 filename', async () => {
    const pendingDir = path.join(testDir, 'inbox/pending');
    await fsAsync.mkdir(pendingDir, { recursive: true });
    const legacyFile = `sender-000000123456789_high_${randomUUID().slice(0, 8)}.md`;
    const legacyContent = `---\nid: legacy-1\ntype: message\nfrom: sender\nto: claw\npriority: high\ntimestamp: 2024-01-01T00:00:00.000Z\n---\n\nLegacy body`;
    await fsAsync.writeFile(path.join(pendingDir, legacyFile), legacyContent, 'utf8');

    const reader = createInboxReader(nfs, audit, testDir);
    const { entries } = await reader.drainInbox();

    expect(entries).toHaveLength(1);
    expect(entries[0].message.content).toBe('Legacy body');
    expect(entries[0].message.priority).toBe('high');
  });

  it('outbox reader can read legacy uuid8 filename', async () => {
    const pendingDir = path.join(testDir, 'outbox/pending');
    await fsAsync.mkdir(pendingDir, { recursive: true });
    const legacyFile = `1234567890123_report_${randomUUID().slice(0, 8)}.md`;
    const legacyContent = `---\nid: legacy-ob-1\ntype: report\nfrom: claw-a\nto: claw-b\ncontent: Legacy outbox\npriority: normal\ntimestamp: 2024-01-01T00:00:00.000Z\n---\n\nLegacy outbox body`;
    await fsAsync.writeFile(path.join(pendingDir, legacyFile), legacyContent, 'utf8');

    const reader = createOutboxReader({ clawRoot: testDir, fs: nfs, audit });
    const latest = await reader.peekLastOutboxPending();

    expect(latest.kind).toBe('found');
    if (latest.kind !== 'found') throw new Error('unreachable');
    expect(latest.message.content).toBe('Legacy outbox body');
  });

  it('new writer filename does not collide with legacy uuid8 filename', async () => {
    const pendingDir = path.join(testDir, 'inbox/pending');
    await fsAsync.mkdir(pendingDir, { recursive: true });
    const legacyFile = `sender-000000123456789_high_${randomUUID().slice(0, 8)}.md`;
    await fsAsync.writeFile(path.join(pendingDir, legacyFile), 'legacy', 'utf8');
    const writer = createInboxWriter(nfs, testDir, audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    const msg: InboxMessage = {
      id: 'new-1',
      type: 'message',
      from: 'sender',
      to: 'claw',
      content: 'New',
      priority: 'high',
      timestamp: new Date().toISOString(),
    };

    await writer.write(msg);

    const files = await fsAsync.readdir(pendingDir);
    expect(files).toHaveLength(2);
    expect(files).toContain(legacyFile);
  });

  it('keeps a new full-UUID outbox file and a legacy uuid8 file distinct and readable', async () => {
    const pendingDir = path.join(testDir, 'outbox/pending');
    await fsAsync.mkdir(pendingDir, { recursive: true });
    const legacyFile = `1234567890123_report_${randomUUID().slice(0, 8)}.md`;
    const legacyContent = `---\nid: legacy-ob-1\ntype: report\nfrom: claw-a\nto: claw-b\npriority: normal\ntimestamp: 2024-01-01T00:00:00.000Z\n---\n\nLegacy outbox body`;
    await fsAsync.writeFile(path.join(pendingDir, legacyFile), legacyContent, 'utf8');
    const writer = createOutboxWriter('claw-a', testDir, nfs, audit, MESSAGING_WRITER_LIMITS_DEFAULT);

    const newPath = await writer.write({ type: 'report', to: 'claw-b', content: 'New outbox body' });

    const newFile = path.basename(newPath);
    expect(newFile).toMatch(new RegExp(`^\\d+_report_${UUID_V4_RE}\\.md$`, 'i'));
    expect(newFile).not.toBe(legacyFile);
    expect((await fsAsync.readdir(pendingDir)).sort()).toEqual([legacyFile, newFile].sort());
    const reader = createOutboxReader({ clawRoot: testDir, fs: nfs, audit });
    const bodies: string[] = [];
    for (const expectedFile of [legacyFile, newFile].sort()) {
      const claimed = await reader.claimNext();
      expect(claimed.status).toBe('claimed');
      if (claimed.status !== 'claimed') throw new Error('unreachable');
      expect(claimed.filename).toBe(expectedFile);
      bodies.push(decodeOutbox(claimed.content).content);
      await claimed.markSkipped();
    }
    expect(bodies.sort()).toEqual(['Legacy outbox body', 'New outbox body']);
    await expect(reader.claimNext()).resolves.toEqual({ status: 'empty' });
  });
});
