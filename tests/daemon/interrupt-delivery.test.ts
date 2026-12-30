/** Phase 2476 Step G：真实文件上的稳定 ID 补投、身份核实与独立收据。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import { createInterruptDelivery } from '../../src/daemon/interrupt-delivery.js';
import {
  createInterruptTargetStore,
  DAEMON_INTERRUPTS_DIR,
  DAEMON_INTERRUPT_DELIVERY_RECEIPT_FILE,
} from '../../src/daemon/interrupt-target.js';
import { USER_INTERRUPT_MESSAGE_TYPE } from '../../src/core/runtime/index.js';
import { NodeFileSystem, type AtomicWriteResult } from '../../src/foundation/fs/index.js';
import {
  createInboxReader,
  createInboxWriter,
  MESSAGING_WRITER_LIMITS_DEFAULT,
  type InboxMessageOptionsBase,
} from '../../src/foundation/messaging/index.js';
import { makeAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const CLAW_ID = 'motion';
let agentDir: string;
let agentFs: NodeFileSystem;
let traceCounter = 1;
const auditRecorder = makeAudit();

function trace(): string {
  return (traceCounter++).toString(16).padStart(16, '0');
}

function store(fs = agentFs) {
  return createInterruptTargetStore({ fs, clawId: CLAW_ID, now: () => 1_700_000_000_000 });
}

async function stopped(fs = agentFs): Promise<string> {
  const traceId = trace();
  const targets = store(fs);
  await targets.open(traceId, 'v1:ABC');
  await targets.submit(traceId);
  return traceId;
}

function writer(fs = agentFs) {
  return createInboxWriter(fs, '.', auditRecorder.audit, MESSAGING_WRITER_LIMITS_DEFAULT);
}

function writeCopy(eventId: string, overrides: Partial<InboxMessageOptionsBase> = {}, fs = agentFs): void {
  writer(fs).writeSync({
    type: USER_INTERRUPT_MESSAGE_TYPE,
    source: 'system',
    to: CLAW_ID,
    messageId: eventId,
    body: '',
    priority: 'normal',
    metadata: { target: eventId.slice('interrupt-'.length) },
    includeDoneWithinMs: Number.MAX_SAFE_INTEGER,
    ...overrides,
  });
}

function delivery(fs = agentFs) {
  return createInterruptDelivery({ fs, clawId: CLAW_ID, audit: auditRecorder.audit });
}

function inboxFiles(location: 'pending' | 'inflight' | 'done'): string[] {
  const dir = path.join(agentDir, 'inbox', location);
  return fsNative.existsSync(dir)
    ? fsNative.readdirSync(dir).filter(name => name.endsWith('.md')).sort()
    : [];
}

function receiptPath(traceId: string): string {
  return path.join(agentDir, DAEMON_INTERRUPTS_DIR, `stop-${traceId}`, DAEMON_INTERRUPT_DELIVERY_RECEIPT_FILE);
}

beforeEach(async () => {
  agentDir = await createTrackedTempDir('interrupt-delivery-');
  agentFs = new NodeFileSystem({ baseDir: agentDir });
  traceCounter = 1;
  auditRecorder.events.length = 0;
});

afterEach(async () => {
  await cleanupTempDir(agentDir);
});

describe('daemon interrupt delivery (phase 2476 Step G)', () => {
  it('只处理 stop；稳定 eventId 跨重开不重复，有效副本核实后才写独立收据', async () => {
    const traceId = await stopped();
    const openTrace = trace();
    const endedTrace = trace();
    const targets = store();
    await targets.open(openTrace, 'v1:open');
    await targets.open(endedTrace, 'v1:end');
    await targets.close(endedTrace);

    expect(await delivery().reconcile()).toEqual([{
      kind: 'delivered', target: traceId, eventId: `interrupt-${traceId}`, location: 'pending',
    }]);
    const inspected = await createInboxReader(agentFs, auditRecorder.audit, '.').byId(`interrupt-${traceId}`, 'inspect');
    expect(inspected).toMatchObject({
      kind: 'pending',
      message: {
        id: `interrupt-${traceId}`, type: USER_INTERRUPT_MESSAGE_TYPE,
        from: 'system', to: CLAW_ID, content: '', metadata: { target: traceId },
      },
    });
    expect(JSON.parse(fsNative.readFileSync(receiptPath(traceId), 'utf8'))).toEqual({
      schema_version: 1, clawId: CLAW_ID, traceId, eventId: `interrupt-${traceId}`,
    });
    expect(await store().pendingDeliveries()).toEqual([]);

    // 模拟重启：新 store、reader、writer 只复查收据，不再生成第二个有效事件。
    expect(await delivery().reconcile()).toEqual([]);
    expect(inboxFiles('pending')).toHaveLength(1);
    expect(inboxFiles('inflight')).toHaveLength(0);
    expect(inboxFiles('done')).toHaveLength(0);
  });

  it('已领取和已 done 的副本分别补收据，返回文件名不替代 byId 核实', async () => {
    const inflightTrace = await stopped();
    const doneTrace = await stopped();
    const reader = createInboxReader(agentFs, auditRecorder.audit, '.');
    writeCopy(`interrupt-${inflightTrace}`);
    writeCopy(`interrupt-${doneTrace}`);
    const inflightClaim = await reader.byId(`interrupt-${inflightTrace}`, 'claim');
    const doneClaim = await reader.byId(`interrupt-${doneTrace}`, 'claim');
    if (inflightClaim.kind !== 'claimed' || doneClaim.kind !== 'claimed') {
      throw new Error('test setup could not claim copies');
    }
    await reader.ack(doneClaim.handle);

    const outcomes = await delivery().reconcile();
    expect(outcomes).toEqual(expect.arrayContaining([
      { kind: 'delivered', target: inflightTrace, eventId: `interrupt-${inflightTrace}`, location: 'inflight' },
      { kind: 'delivered', target: doneTrace, eventId: `interrupt-${doneTrace}`, location: 'done' },
    ]));
    expect(inboxFiles('inflight')).toHaveLength(1);
    expect(inboxFiles('done')).toHaveLength(1);
    expect(fsNative.existsSync(receiptPath(inflightTrace))).toBe(true);
    expect(fsNative.existsSync(receiptPath(doneTrace))).toBe(true);
  });

  it('同 eventId 异体只留冲突证据，不覆盖、不写收据，也不生成第二份', async () => {
    const traceId = await stopped();
    const eventId = `interrupt-${traceId}`;
    writeCopy(eventId, {
      source: 'user', body: 'forged execution', priority: 'critical', metadata: { target: 'f'.repeat(16) },
    });
    const before = inboxFiles('pending').map(name => fsNative.readFileSync(path.join(agentDir, 'inbox', 'pending', name), 'utf8'));

    expect(await delivery().reconcile()).toEqual([{
      kind: 'conflict', target: traceId, eventId, error: 'source mismatch',
    }]);
    const after = inboxFiles('pending').map(name => fsNative.readFileSync(path.join(agentDir, 'inbox', 'pending', name), 'utf8'));
    expect(after).toEqual(before);
    expect(after[0]).toContain('forged execution');
    expect(fsNative.existsSync(receiptPath(traceId))).toBe(false);
    expect((await store().pendingDeliveries()).map(target => target.traceId)).toEqual([traceId]);
  });

  it('写后抛错仍以实际副本收敛；收据失败可重试且不重复补投', async () => {
    class ThrowAfterInboxCommitFs extends NodeFileSystem {
      override writeAtomicSync(relativePath: string, content: string): AtomicWriteResult {
        const result = super.writeAtomicSync(relativePath, content);
        if (relativePath.startsWith('inbox/pending/') && relativePath.endsWith('.md')) {
          throw new Error('simulated post-commit write error');
        }
        return result;
      }
    }
    const throwingFs = new ThrowAfterInboxCommitFs({ baseDir: agentDir });
    const traceId = await stopped();
    expect(await delivery(throwingFs).reconcile()).toEqual([{
      kind: 'delivered', target: traceId, eventId: `interrupt-${traceId}`, location: 'pending',
    }]);
    expect(inboxFiles('pending')).toHaveLength(1);

    class ReceiptFailureFs extends NodeFileSystem {
      fail = true;
      override async writeAtomicExisting(relativePath: string, content: string): Promise<AtomicWriteResult> {
        if (this.fail && relativePath.endsWith(`/${DAEMON_INTERRUPT_DELIVERY_RECEIPT_FILE}`)) {
          this.fail = false;
          throw new Error('simulated receipt failure');
        }
        return super.writeAtomicExisting(relativePath, content);
      }
    }
    const receiptFs = new ReceiptFailureFs({ baseDir: agentDir });
    const secondTrace = await stopped();
    expect(await delivery(receiptFs).reconcile()).toEqual([{
      kind: 'retry', target: secondTrace, eventId: `interrupt-${secondTrace}`,
      error: 'delivery receipt: simulated receipt failure',
    }]);
    expect(await delivery(receiptFs).reconcile()).toEqual([{
      kind: 'delivered', target: secondTrace, eventId: `interrupt-${secondTrace}`, location: 'pending',
    }]);
    expect(inboxFiles('pending')).toHaveLength(2);
  });
});
