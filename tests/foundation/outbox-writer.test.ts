import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { createOutboxWriter, MESSAGING_WRITER_LIMITS_DEFAULT } from '../../src/foundation/messaging/index.js';
import type { OutboxWriteOptions } from '../../src/foundation/messaging/outbox-writer.js';
import { MESSAGING_AUDIT_EVENTS } from '../../src/foundation/messaging/audit-events.js';
import { decodeOutbox } from '../../src/foundation/messaging/codec-outbox.js';
import { createAuditReader, createAuditWriter, type AuditRecord } from '../../src/foundation/audit/index.js';

const UUID_V4_RE = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const FROZEN_TIMESTAMP_MS = 1_234_567_890_123;

function extractUuid(filename: string): string | undefined {
  const match = filename.match(new RegExp(`(${UUID_V4_RE})\\.md$`, 'i'));
  return match?.[1];
}

// @verifies Messaging-OUT-ID
describe('OutboxWriter', () => {
  let tmpDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('ob-test-');
    fs = new NodeFileSystem({ baseDir: tmpDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(tmpDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await audit.disposeWithOutcome();
    await cleanupTempDir(tmpDir);
  });

  function makeWriter() {
    return createOutboxWriter('claw-a', tmpDir, fs, audit, MESSAGING_WRITER_LIMITS_DEFAULT);
  }

  async function readAuditEvents(): Promise<AuditRecord[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const events: AuditRecord[] = [];
      for await (const event of reader.read()) events.push(event);
      return events;
    } finally {
      reader.close();
    }
  }

  it('write success creates a report in outbox/pending and audits OUTBOX_SENT', async () => {
    const writer = makeWriter();

    const filePath = await writer.write({ type: 'report', to: 'claw-b', content: 'Hello' });

    expect(filePath).toContain('outbox/pending/');
    await expect(fsp.readFile(filePath, 'utf8')).resolves.toContain('Hello');
    const events = await readAuditEvents();
    const sent = events.find(event => event.type === MESSAGING_AUDIT_EVENTS.OUTBOX_SENT);
    expect(sent).toBeDefined();
    expect(sent?.cols).toContain('from=claw-a');
    expect(sent?.cols).toContain('to=claw-b');
    expect(sent?.cols).toContain('type=report');
  });

  it('write with contract_id keeps metadata opaque in the file and out of audit identity columns', async () => {
    const writer = makeWriter();

    const filePath = await writer.write({
      type: 'result',
      to: 'claw-b',
      content: 'Update',
      metadata: { contract_id: 'contract-123' },
    });

    const content = await fsp.readFile(filePath, 'utf8');
    expect(content).toContain('contract_id: "contract-123"');
    expect(decodeOutbox(content).metadata).toEqual({ contract_id: 'contract-123' });
    const events = await readAuditEvents();
    const sent = events.find(event => event.type === MESSAGING_AUDIT_EVENTS.OUTBOX_SENT);
    expect(sent?.cols.some(column => column.startsWith('id='))).toBe(true);
    expect(sent?.cols).toContain('type=result');
    expect(sent?.cols.some(column => column.includes('contract_id') || column.includes('contractId'))).toBe(false);
  });

  it('write failure audits OUTBOX_SEND_FAILED, throws, and leaves no pending file', async () => {
    const writer = makeWriter();
    const writeAtomic = vi.spyOn(fs, 'writeAtomic').mockRejectedValueOnce(new Error('disk full'));

    await expect(writer.write({ type: 'error', to: 'claw-b', content: 'Oops' })).rejects.toThrow('disk full');

    expect(writeAtomic.mock.calls.length).toBeGreaterThanOrEqual(1);
    const events = await readAuditEvents();
    const failed = events.find(event => event.type === MESSAGING_AUDIT_EVENTS.OUTBOX_SEND_FAILED);
    expect(failed?.cols.some(column => column.includes('reason=disk full'))).toBe(true);
    await expect(fsp.readdir(path.join(tmpDir, 'outbox/pending'))).resolves.toEqual([]);
  });

  it('creates outboxDir automatically when it does not exist', async () => {
    await makeWriter().write({ type: 'error', to: 'claw-b', content: 'OK' });

    const stat = await fsp.stat(path.join(tmpDir, 'outbox/pending'));
    expect(stat.isDirectory()).toBe(true);
  });

  it.each<OutboxWriteOptions['type']>(['report', 'question', 'result', 'error'])(
    'uses one complete UUID for a %s envelope id and filename suffix',
    async type => {
      const filePath = await makeWriter().write({ type, to: 'claw-b', content: type });
      const basename = path.basename(filePath);

      expect(basename).toMatch(new RegExp(`^\\d+_${type}_${UUID_V4_RE}\\.md$`, 'i'));
      const suffix = extractUuid(basename);
      expect(suffix).toBeDefined();
      const decoded = decodeOutbox(await fsp.readFile(filePath, 'utf8'));
      expect(decoded.id).toBe(`claw-a-${suffix}`);
      expect(decoded.type).toBe(type);
      expect(decoded.content).toBe(type);
    },
  );

  it('concurrent writes with frozen timestamp produce five distinct complete round-trips and no invariant audits', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(FROZEN_TIMESTAMP_MS);
    const writer = makeWriter();
    const writes = Array.from({ length: 5 }, (_, index) =>
      writer.write({ type: 'report', to: 'claw-b', content: `report ${index}` }),
    );

    const filePaths = await Promise.all(writes);

    expect(new Set(filePaths).size).toBe(5);
    const outboxDir = path.join(tmpDir, 'outbox/pending');
    const files = await fsp.readdir(outboxDir);
    expect(files).toHaveLength(5);
    expect(new Set(files.map(extractUuid)).size).toBe(5);
    const contents: string[] = [];
    for (const file of files) {
      expect(file).toMatch(new RegExp(`^${FROZEN_TIMESTAMP_MS}_report_${UUID_V4_RE}\\.md$`, 'i'));
      const decoded = decodeOutbox(await fsp.readFile(path.join(outboxDir, file), 'utf8'));
      expect(decoded.id).toBe(`claw-a-${extractUuid(file)}`);
      contents.push(decoded.content);
    }
    expect(contents.sort()).toEqual(['report 0', 'report 1', 'report 2', 'report 3', 'report 4']);
    const events = await readAuditEvents();
    expect(events.some(event => event.type === MESSAGING_AUDIT_EVENTS.MESSAGING_MESSAGE_INVARIANT_VIOLATED)).toBe(false);
  });
});
