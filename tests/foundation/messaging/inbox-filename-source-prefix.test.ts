import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsAsync from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  createInboxWriter,
  InboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
} from '../../../src/foundation/messaging/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import type { InboxMessage } from '../../../src/foundation/messaging/types.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const UUID_V4_RE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

// @verifies Messaging-IN-ID
describe('inbox filename source prefix (phase 1047)', () => {
  let testDir: string;
  let nfs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let writer: InboxWriter;

  beforeEach(async () => {
    testDir = await createTrackedTempDir('inbox-prefix-');
    nfs = new NodeFileSystem({ baseDir: testDir });
    const auditFs = new NodeFileSystem({ baseDir: path.join(testDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    writer = createInboxWriter(nfs, '.', audit, MESSAGING_WRITER_LIMITS_DEFAULT);
  });

  afterEach(async () => {
    await audit.disposeWithOutcome();
    await cleanupTempDir(testDir);
  });

  it('write() filename contains source prefix from msg.from', async () => {
    const msg: InboxMessage = {
      id: `test-${randomUUID()}`,
      type: 'message',
      from: 'claw-a',
      to: 'claw-b',
      content: 'Hello',
      priority: 'normal',
      timestamp: new Date().toISOString(),
    };

    await writer.write(msg);

    const files = await fsAsync.readdir(path.join(testDir, 'inbox/pending'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(new RegExp(`^claw-a-\\d{15}_normal_${UUID_V4_RE}\\.md$`, 'i'));
  });

  it('writeSync() filename contains source prefix from opts.source', () => {
    writer.writeSync({
      type: 'ping',
      source: 'motion',
      priority: 'high',
      body: 'test body',
    });

    const files = fsSync.readdirSync(path.join(testDir, 'inbox/pending'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(new RegExp(`^motion-\\d{15}_high_${UUID_V4_RE}\\.md$`, 'i'));
  });
});
