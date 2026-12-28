import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import { notifyClaw } from '../../../src/foundation/messaging/notify.js';
import { CLAWS_DIR } from '../../../src/foundation/claw-identity/index.js';
import { MESSAGING_AUDIT_EVENTS } from '../../../src/foundation/messaging/audit-events.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, createAuditReader, type AuditRecord } from '../../../src/foundation/audit/index.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

const MOTION_CLAW_ID = 'motion';

function makeNotifyArgs(tempDir: string, targetClawId: string) {
  const isMotion = targetClawId === MOTION_CLAW_ID;
  const targetClawRoot = isMotion
    ? path.join(tempDir, MOTION_CLAW_ID)
    : path.join(tempDir, CLAWS_DIR, targetClawId);
  return {
    targetClawRoot,
    dlqClawRoot: isMotion ? undefined : path.join(tempDir, MOTION_CLAW_ID),
  };
}

describe('dead letter queue (phase 1372 sub-4)', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    tempDir = await createTempDir();
    fs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  async function readAudit(): Promise<AuditRecord[]> {
    const rows: AuditRecord[] = [];
    for await (const rec of createAuditReader(auditFs, 'audit.tsv').read()) rows.push(rec);
    return rows;
  }

  // @verifies Messaging-NOTIFY
  it('unknown targetClawId → writes to motion/inbox/dead-letter/ + emits UNKNOWN_DESTINATION_DLQ', async () => {
    // Do NOT create claws/ghost-claw — simulate unknown destination
    const { targetClawRoot, dlqClawRoot } = makeNotifyArgs(tempDir, 'ghost-claw');
    notifyClaw(fs, targetClawRoot, dlqClawRoot, {
      type: 'message',
      source: 'motion',
      priority: 'normal',
      body: 'orphan message',
    }, audit);

    // Verify DLQ dir created and file written
    const dlqFiles = fs.listSync(path.join('motion', 'inbox', 'dead-letter'));
    expect(dlqFiles.length).toBe(1);

    const content = fs.readSync(path.join('motion', 'inbox', 'dead-letter', dlqFiles[0].name));
    expect(content).toMatch(/orphan message/);
    expect(content).toMatch(/from: "motion"/);

    // Verify audit emit
    const dlqEvent = (await readAudit()).find(e => e.type === MESSAGING_AUDIT_EVENTS.UNKNOWN_DESTINATION_DLQ);
    expect(dlqEvent).toBeDefined();
    expect(dlqEvent!.cols).toContain('target_claw_id=ghost-claw');
    expect(dlqEvent!.cols).toContain('reason=claw_not_found');
  });

  // @verifies Messaging-NOTIFY
  // @verifies Messaging-PATH
  it('unknown targetClawId → 0 silent routing motion (no orphan claw dir created)', async () => {
    const { targetClawRoot, dlqClawRoot } = makeNotifyArgs(tempDir, 'nonexistent-claw');
    notifyClaw(fs, targetClawRoot, dlqClawRoot, {
      type: 'message',
      source: 'motion',
      priority: 'normal',
      body: 'test',
    }, audit);

    // claws/nonexistent-claw must NOT exist
    const orphanRoot = path.join(tempDir, 'claws', 'nonexistent-claw');
    expect(fs.existsSync(orphanRoot)).toBe(false);

    // DLQ file must exist
    const dlqFiles = fs.listSync(path.join('motion', 'inbox', 'dead-letter'));
    expect(dlqFiles.length).toBe(1);
    expect((await readAudit()).some(e => e.type === MESSAGING_AUDIT_EVENTS.UNKNOWN_DESTINATION_DLQ)).toBe(true);
  });

  // @verifies Messaging-PATH
  it('known targetClawId → normal inbox delivery, no DLQ', async () => {
    // Pre-create target claw
    fs.ensureDirSync(path.join('claws', 'known-claw'));

    const { targetClawRoot, dlqClawRoot } = makeNotifyArgs(tempDir, 'known-claw');
    notifyClaw(fs, targetClawRoot, dlqClawRoot, {
      type: 'message',
      source: 'motion',
      priority: 'normal',
      body: 'normal delivery',
    }, audit);

    // Verify normal inbox delivery
    const inboxFiles = fs.listSync(path.join('claws', 'known-claw', 'inbox', 'pending'));
    expect(inboxFiles.length).toBe(1);

    // Verify no DLQ event
    const records = await readAudit();
    const dlqEvents = records.filter(e => e.type === MESSAGING_AUDIT_EVENTS.UNKNOWN_DESTINATION_DLQ);
    expect(dlqEvents.length).toBe(0);

    // Verify no DLQ dir created
    expect(fs.existsSync(path.join('motion', 'inbox', 'dead-letter'))).toBe(false);
  });

  // @verifies Messaging-PATH
  it('motion targetClawId → normal motion inbox delivery, no DLQ', async () => {
    // phase 1170: motion root must exist; Messaging no longer owns claw root creation.
    fs.ensureDirSync(MOTION_CLAW_ID);

    const { targetClawRoot, dlqClawRoot } = makeNotifyArgs(tempDir, MOTION_CLAW_ID);
    notifyClaw(fs, targetClawRoot, dlqClawRoot, {
      type: 'message',
      source: 'system',
      priority: 'high',
      body: 'motion internal',
    }, audit);

    const motionInboxFiles = fs.listSync(path.join('motion', 'inbox', 'pending'));
    expect(motionInboxFiles.length).toBe(1);

    const records = await readAudit();
    const dlqEvents = records.filter(e => e.type === MESSAGING_AUDIT_EVENTS.UNKNOWN_DESTINATION_DLQ);
    expect(dlqEvents.length).toBe(0);

    const rejectedEvents = records.filter(
      e => e.type === MESSAGING_AUDIT_EVENTS.UNKNOWN_DESTINATION_REJECTED,
    );
    expect(rejectedEvents.length).toBe(0);
  });

  // @verifies Messaging-PATH
  // @verifies Messaging-NOTIFY
  it('missing target without DLQ rejects without creating an orphan root', async () => {
    const { targetClawRoot } = makeNotifyArgs(tempDir, MOTION_CLAW_ID);

    notifyClaw(fs, targetClawRoot, undefined, {
      type: 'message',
      source: 'system',
      body: 'must not be written',
    }, audit);

    expect(fs.existsSync(path.join(tempDir, MOTION_CLAW_ID))).toBe(false);
    const records = await readAudit();
    expect(records.filter(e => e.type === MESSAGING_AUDIT_EVENTS.UNKNOWN_DESTINATION_REJECTED)
      .map(e => [e.type, ...e.cols])).toEqual([[
      MESSAGING_AUDIT_EVENTS.UNKNOWN_DESTINATION_REJECTED,
      'target_claw_id=motion',
      'reason=claw_not_found',
      'fallback=unavailable',
    ]]);
    expect(records.some(
      e => e.type === MESSAGING_AUDIT_EVENTS.INBOX_WRITTEN,
    )).toBe(false);
  });

  it('rejected audit failure still fail-closed', () => {
    const { targetClawRoot } = makeNotifyArgs(tempDir, MOTION_CLAW_ID);
    const message = {
      type: 'message',
      source: 'system',
      body: 'must not be written',
    } as const;
    const throwingAudit = {
      write: () => {
        throw new Error('audit unavailable');
      },
    };

    expect(() => notifyClaw(
      fs,
      targetClawRoot,
      undefined,
      message,
      throwingAudit,
    )).not.toThrow();
    expect(fs.existsSync(targetClawRoot)).toBe(false);
  });
});
