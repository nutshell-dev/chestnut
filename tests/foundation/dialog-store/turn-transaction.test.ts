/**
 * DialogStore turn transaction (beginTurn/commitTurn/rollbackTurn)
 * Phase 1285 reverse tests
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import { DialogStore, DIALOG_AUDIT_EVENTS } from '../../../src/foundation/dialog-store/index.js';
import { NodeFileSystem, type FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditReader,
  createAuditWriter,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

type AuditEventTuple = [string, ...string[]];

function wrapFsFaults(fs: FileSystem, overrides: Partial<FileSystem>): FileSystem {
  return new Proxy(fs, {
    get(target, property) {
      if (Reflect.has(overrides, property)) return Reflect.get(overrides, property);
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('DialogStore turn transaction (phase 1285)', () => {
  let tempDir: string;
  let nodeFs: NodeFileSystem;
  let fs: FileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;
  let store: DialogStore;
  const filename = 'current.json';
  const clawId = 'test-claw';

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('dialog-turn-transaction-');
    nodeFs = new NodeFileSystem({ baseDir: tempDir });
    fs = nodeFs;
    auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
    store = new DialogStore(fs, '', audit, filename, clawId);
  });

  afterEach(async () => {
    expect(audit.disposeWithOutcome().observations.every(observation => observation.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  async function readAuditEvents(): Promise<AuditEventTuple[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    const events: AuditEventTuple[] = [];
    try {
      for await (const record of reader.read()) events.push([record.type, ...record.cols]);
    } finally {
      reader.close();
    }
    return events;
  }

  it('beginTurn captures snapshot and emits TURN_BEGIN', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }], toolsForLLM: [] });
    await store.beginTurn();

    const beginEvents = (await readAuditEvents()).filter(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_BEGIN);
    expect(beginEvents).toHaveLength(1);
  });

  it('commitTurn clears snapshot and emits TURN_COMMIT', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }], toolsForLLM: [] });
    await store.beginTurn();
    await store.commitTurn();

    const commitEvents = (await readAuditEvents()).filter(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_COMMIT);
    expect(commitEvents).toHaveLength(1);
  });

  it('rollbackTurn restores pre-turn state and emits TURN_ROLLBACK', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }], toolsForLLM: [] });
    await store.beginTurn();

    // Append mid-turn message
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }], toolsForLLM: [] });

    await store.rollbackTurn('user_interrupt');

    const { session } = await store.load();
    expect(session.messages).toHaveLength(1);
    expect(session.messages[0].content).toBe('hi');

    const rollbackEvents = (await readAuditEvents()).filter(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_ROLLBACK);
    expect(rollbackEvents).toHaveLength(1);
    expect(rollbackEvents[0].some(c => c.includes('reason=user_interrupt'))).toBe(true);
  });

  it('save during transaction still writes current.json incrementally', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }], toolsForLLM: [] });
    await store.beginTurn();
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'mid' }], toolsForLLM: [] });

    // current.json should reflect mid-turn state
    const { session } = await store.load();
    expect(session.messages).toHaveLength(2);
  });

  it('rollbackTurn without beginTurn is no-op', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }], toolsForLLM: [] });
    await store.rollbackTurn('test');

    const { session } = await store.load();
    expect(session.messages).toHaveLength(1);

    const rollbackEvents = (await readAuditEvents()).filter(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_ROLLBACK);
    expect(rollbackEvents).toHaveLength(0);
  });

  it('new process rolls an open transaction back to the last complete session', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'complete' }], toolsForLLM: [] });
    await store.beginTurn();
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'complete' }, { role: 'assistant', content: 'partial' }],
      toolsForLLM: [],
    });

    const restarted = new DialogStore(fs, '', audit, filename, clawId);
    const result = await restarted.load();

    expect(result.source).toBe('current');
    if (result.source !== 'current') throw new Error(`unexpected source ${result.source}`);
    expect(result.session.messages).toEqual([{ role: 'user', content: 'complete' }]);
    await expect(fs.read('turn-transaction.json')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' });
    expect((await readAuditEvents())).toContainEqual(expect.arrayContaining([
      DIALOG_AUDIT_EVENTS.TURN_RECOVERED,
      expect.stringMatching(/^transaction_id=/),
      'action=rollback_open',
    ]));
  });

  it('new process retains a committed turn when decision-record cleanup previously failed', async () => {
    let failDelete = true;
    fs = wrapFsFaults(nodeFs, {
      delete: async filePath => {
        if (failDelete && filePath === 'turn-transaction.json') {
          failDelete = false;
          throw new Error('cleanup unavailable');
        }
        return nodeFs.delete(filePath);
      },
    });
    store = new DialogStore(fs, '', audit, filename, clawId);
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'complete' }], toolsForLLM: [] });
    await store.beginTurn();
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'complete' }, { role: 'assistant', content: 'committed' }],
      toolsForLLM: [],
    });
    await store.commitTurn();

    const restarted = new DialogStore(fs, '', audit, filename, clawId);
    const result = await restarted.load();

    expect(result.source).toBe('current');
    if (result.source !== 'current') throw new Error(`unexpected source ${result.source}`);
    expect(result.session.messages.at(-1)?.content).toBe('committed');
    await expect(fs.read('turn-transaction.json')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' });
    expect((await readAuditEvents())).toContainEqual(expect.arrayContaining([
      DIALOG_AUDIT_EVENTS.TURN_RECOVERED,
      expect.stringMatching(/^transaction_id=/),
      'action=retain_committed',
    ]));
  });

  // -------------------------------------------------------------------------
  // Phase 1955 Step C: step checkpoint / tool journal
  // -------------------------------------------------------------------------

  it('Phase 1955 C: checkpoint + journal 让新进程保留已完成 step（不回滚）', async () => {
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }],
      toolsForLLM: [],
    });
    await store.beginTurn();
    await store.save({
      systemPrompt: 'sp',
      messages: [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: 'step-1 done' },
      ],
      toolsForLLM: [],
    });
    await store.turnRecovery!.recordToolStarted({
      toolUseId: 'tool-1',
      toolName: 'write_file',
      input: { path: 'a.txt' },
      startedAtMs: Date.now(),
    });
    await store.turnRecovery!.recordToolResult({
      toolUseId: 'tool-1',
      toolName: 'write_file',
      success: true,
      content: 'written',
      resultAtMs: Date.now(),
    });
    await store.turnRecovery!.checkpointTurn(1);

    const restarted = new DialogStore(fs, '', audit, filename, clawId);
    const result = await restarted.load();

    expect(result.source).toBe('current');
    if (result.source !== 'current') throw new Error(`unexpected source ${result.source}`);
    expect(result.session.messages.map(m => m.content)).toEqual(['task', 'step-1 done']);
    await expect(fs.read('turn-transaction.json')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' });
    expect((await readAuditEvents())).toContainEqual(expect.arrayContaining([
      DIALOG_AUDIT_EVENTS.TURN_RECOVERED,
      expect.stringMatching(/^transaction_id=/),
      'action=retain_checkpoint',
      'checkpoint_step=1',
    ]));
  });

  it('Phase 1956 B: discardCurrentStep 保留 dialog/checkpoint/journal 并返回 typed disposition', async () => {
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }],
      toolsForLLM: [],
    });
    await store.beginTurn();
    await store.turnRecovery!.beginStep(1);
    await store.save({
      systemPrompt: 'sp',
      messages: [
        { role: 'user', content: 'task' },
        { role: 'assistant', content: 'step-1 done' },
      ],
      toolsForLLM: [],
    });
    await store.turnRecovery!.recordToolStarted({
      toolUseId: 'tool-1',
      toolName: 'write_file',
      input: {},
      startedAtMs: Date.now(),
    });
    await store.turnRecovery!.recordToolResult({
      toolUseId: 'tool-1',
      toolName: 'write_file',
      success: true,
      content: 'written',
      resultAtMs: Date.now(),
    });
    await store.turnRecovery!.checkpointTurn(1);
    await store.turnRecovery!.beginStep(2);

    const disposition = await store.turnRecovery!.discardCurrentStep('turn_failure:provider_recovery_scheduled');

    expect(disposition.preservedCheckpoint?.stepIndex).toBe(1);
    expect(disposition.discardedStepIndex).toBe(2);
    expect(disposition.discardedPendingLlmResponse).toBe(false);
    expect(disposition.preservedToolJournalCount).toBe(1);
    expect(disposition.reason).toBe('turn_failure:provider_recovery_scheduled');
    const { session } = await store.load();
    expect(session.messages.map(m => m.content)).toEqual(['task', 'step-1 done']);
    await expect(fs.read('turn-transaction.json')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' });
    expect((await readAuditEvents())).toContainEqual(expect.arrayContaining([
      DIALOG_AUDIT_EVENTS.TURN_COMMIT,
      expect.stringMatching(/^transaction_id=/),
      'reason=turn_failure:provider_recovery_scheduled',
      'action=discard_current_step',
      'checkpoint_step=1',
    ]));
  });

  it('Phase 1956 B: 无 checkpoint 时 discardCurrentStep 同样只丢当前 step（不回滚、保留已注入消息）', async () => {
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }],
      toolsForLLM: [],
    });
    await store.beginTurn();
    // turn 起步后注入的业务消息已持久化（首 step 尚未完成，无 checkpoint）
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }, { role: 'user', content: 'injected inbox' }],
      toolsForLLM: [],
    });
    await store.turnRecovery!.beginStep(1);

    const disposition = await store.turnRecovery!.discardCurrentStep('turn_failure:provider_recovery_scheduled');

    expect(disposition.preservedCheckpoint).toBeNull();
    expect(disposition.discardedStepIndex).toBe(1);
    const { session } = await store.load();
    expect(session.messages.map(m => m.content)).toEqual(['task', 'injected inbox']);
    await expect(fs.read('turn-transaction.json')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' });
    expect((await readAuditEvents())).toContainEqual(expect.arrayContaining([
      DIALOG_AUDIT_EVENTS.TURN_COMMIT,
      expect.stringMatching(/^transaction_id=/),
      'action=discard_current_step',
      'checkpoint_step=none',
    ]));
  });

  it('Phase 1956 B: beginStep 持久化 step-start 边界，pending 响应证据随 discard 丢弃', async () => {
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }],
      toolsForLLM: [],
    });
    await store.beginTurn();
    await store.turnRecovery!.beginStep(1);
    await store.turnRecovery!.recordLlmResponse({
      committedAtMs: Date.now(),
      stopReason: 'tool_use',
      content: [{ type: 'text', text: 'partial' }],
    });

    const raw = await fs.read('turn-transaction.json');
    expect(raw).toContain('"currentStep"');
    expect(raw).toContain('"stepIndex": 1');

    const disposition = await store.turnRecovery!.discardCurrentStep('turn_failure:unknown');
    expect(disposition.discardedPendingLlmResponse).toBe(true);
    expect(disposition.discardedStepIndex).toBe(1);
    expect(disposition.preservedCheckpoint).toBeNull();
  });

  it('Phase 1956 D: 结果提交失败留证 result_delivery_failed，discard 时原样保留', async () => {
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }],
      toolsForLLM: [],
    });
    await store.beginTurn();
    await store.turnRecovery!.beginStep(1);
    await store.turnRecovery!.recordToolStarted({
      toolUseId: 'tool-1',
      toolName: 'write_file',
      input: { path: 'a.txt' },
      startedAtMs: Date.now(),
    });
    // 工具副作用已发生、结果事实提交失败 → durable 留证（不可重跑证据）
    await store.turnRecovery!.recordToolResultDeliveryFailure({
      toolUseId: 'tool-1',
      toolName: 'write_file',
      error: 'disk full',
      failedAtMs: Date.now(),
    });

    const raw = await fs.read('turn-transaction.json');
    expect(raw).toContain('result_delivery_failed');
    expect(raw).toContain('disk full');

    const disposition = await store.turnRecovery!.discardCurrentStep('turn_failure:unknown');
    expect(disposition.preservedToolJournalCount).toBe(1);
    expect((await readAuditEvents())).toContainEqual(expect.arrayContaining([
      DIALOG_AUDIT_EVENTS.TURN_COMMIT,
      expect.stringMatching(/^transaction_id=/),
      'action=discard_current_step',
      'journal_facts=1',
    ]));
  });

  it('Phase 1956 B: beginStep/discardCurrentStep 无活跃事务严格抛错', async () => {
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }],
      toolsForLLM: [],
    });

    await expect(store.turnRecovery!.beginStep(1)).rejects.toThrow(/No active dialog turn transaction/);
    await expect(store.turnRecovery!.discardCurrentStep('x')).rejects.toThrow(/No active dialog turn transaction/);
  });

  it('Phase 1955 C: turn 结算后的迟到 checkpoint 是 no-op（不抛错）', async () => {
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'task' }],
      toolsForLLM: [],
    });
    await store.beginTurn();
    await store.save({
      systemPrompt: 'sp',
      messages: [{ role: 'assistant', content: 'done' }],
      toolsForLLM: [],
    });
    await store.commitTurn();

    await expect(store.turnRecovery!.checkpointTurn(1)).resolves.toBeUndefined();
    await expect(fs.read('turn-transaction.json')).rejects.toMatchObject({ code: 'FS_NOT_FOUND' });
  });

  // @verifies DialogStore-TX-BAD-RECORD
  it('malformed transaction record fails closed without reading partial current as authoritative', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'assistant', content: 'partial' }], toolsForLLM: [] });
    await fs.writeAtomic('turn-transaction.json', '{broken');

    const restarted = new DialogStore(fs, '', audit, filename, clawId);
    const result = await restarted.load();

    expect(result).toMatchObject({ source: 'io_error', session: null });
    expect((await readAuditEvents()).some(event => event[0] === DIALOG_AUDIT_EVENTS.TURN_RECOVERY_FAILED)).toBe(true);
  });

  // @verifies DialogStore-TX-BAD-RECORD
  it('unreadable transaction record fails closed and persists the EACCES recovery event', async () => {
    await store.save({ systemPrompt: 'sp', messages: [{ role: 'assistant', content: 'partial' }], toolsForLLM: [] });
    await nodeFs.writeAtomic('turn-transaction.json', JSON.stringify({
      version: 1,
      state: 'committed',
      transactionId: 'tx-eacces',
      committedAt: '2026-12-30T00:00:00.000Z',
      reason: 'test',
    }));
    const faultFs = wrapFsFaults(nodeFs, {
      read: async filePath => {
        if (filePath === 'turn-transaction.json') {
          throw Object.assign(new Error('EACCES: transaction record denied'), { code: 'EACCES' });
        }
        return nodeFs.read(filePath);
      },
    });

    const restarted = new DialogStore(faultFs, '', audit, filename, clawId);
    const result = await restarted.load();

    expect(result).toMatchObject({ source: 'io_error', session: null });
    const events = await readAuditEvents();
    expect(events).toContainEqual(expect.arrayContaining([
      DIALOG_AUDIT_EVENTS.TURN_RECOVERY_FAILED,
      expect.stringContaining('EACCES'),
    ]));
  });
});
