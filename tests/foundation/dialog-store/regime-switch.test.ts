import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as path from 'node:path';
import {
  DialogStore,
  performRegimeSwitch,
  type Message,
} from '../../../src/foundation/dialog-store/index.js';
import { extractLastTurn } from '../../../src/foundation/dialog-store/regime-switch.js';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import {
  createAuditReader,
  createAuditWriter,
  type AuditRecord,
  type ConfirmedAuditLog,
} from '../../../src/foundation/audit/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

describe('extractLastTurn (phase 918)', () => {
  // @verifies DialogStore-LAST-TURN-SELECT
  it('returns messages from the last genuine user input, skipping pure tool_result user messages', () => {
    const messages: Message[] = [
      { role: 'user', content: 'genuine input' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'f', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'r' }] },
    ];
    const inherited = extractLastTurn(messages);
    expect(inherited[0].role).toBe('user');
    expect(inherited[0].content).toBe('genuine input');
    expect(inherited).toHaveLength(3);
  });

  // @verifies DialogStore-LAST-TURN-SELECT
  it('skips multiple trailing pure tool_result user messages', () => {
    const messages: Message[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'f', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'r1' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu2', name: 'f', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'r2' }] },
    ];
    const inherited = extractLastTurn(messages);
    expect(inherited[0].content).toBe('first');
    expect(inherited).toHaveLength(5);
  });

  // @verifies DialogStore-LAST-TURN-SELECT
  it('skips user messages that mix tool_result with text', () => {
    const messages: Message[] = [
      { role: 'user', content: 'genuine' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'f', input: {} }] },
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'tu1', content: 'r' },
        { type: 'text', text: 'follow-up' },
      ] },
    ];
    const inherited = extractLastTurn(messages);
    expect(inherited[0].role).toBe('user');
    expect(inherited[0].content).toBe('genuine');
    expect(inherited).toHaveLength(3);
  });

  // @verifies DialogStore-LAST-TURN-SELECT
  it('falls back to all messages when there is no genuine user input', () => {
    const messages: Message[] = [{ role: 'assistant', content: 'hi' }];
    expect(extractLastTurn(messages)).toEqual(messages);
  });

  // @verifies DialogStore-LAST-TURN-SELECT
  it('returns all messages when the only user message is a plain string', () => {
    const messages: Message[] = [{ role: 'user', content: 'plain' }];
    expect(extractLastTurn(messages)).toEqual(messages);
  });
});

describe('performRegimeSwitch with real stores and audit', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ConfirmedAuditLog;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('dialog-regime-switch-');
    fs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
  });

  afterEach(async () => {
    expect(audit.disposeWithOutcome().observations.every(observation => observation.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  function makeStore(): DialogStore {
    return new DialogStore(fs, 'dialog', audit, 'current.json', 'claw-regime');
  }

  async function readAudit(): Promise<AuditRecord[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    const records: AuditRecord[] = [];
    try {
      for await (const record of reader.read()) records.push(record);
    } finally {
      reader.close();
    }
    return records;
  }

  // @verifies DialogStore-REGIME-SWITCH
  it('persists a synthetic result for a trailing unpaired tool_use and archives the old session', async () => {
    const currentStore = makeStore();
    await currentStore.save({
      systemPrompt: 'old prompt',
      messages: [{
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu1', name: 'old_tool', input: {} }],
      }],
      toolsForLLM: [],
    });

    const result = await performRegimeSwitch({
      strategy: 'all', newSystemPrompt: 'new prompt', currentStore,
      dialogStoreFactory: makeStore, toolsForLLM: [], systemFs: fs, audit,
    });

    const loaded = await result.newStore.load();
    expect(loaded.source).toBe('current');
    expect(loaded.session.messages.at(-1)).toMatchObject({
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tu1',
        content: expect.stringContaining("Tool call 'old_tool'"),
        is_error: true,
      }],
    });
    expect(await currentStore.listArchives()).toHaveLength(1);
    expect((await readAudit()).filter(record => record.type === 'regime_switch')).toHaveLength(1);
  });

  // @verifies DialogStore-REGIME-SWITCH
  it.each([
    { strategy: 'all', inheritedCount: 4, discardedCount: 0, expectedContent: ['first', 'old answer', 'second', 'tool output'] },
    { strategy: 'last-turn', inheritedCount: 2, discardedCount: 2, expectedContent: ['second', 'tool output'] },
    { strategy: 'none', inheritedCount: 0, discardedCount: 4, expectedContent: [] },
  ] as const)('persists the $strategy inheritance strategy', async ({
    strategy, inheritedCount, discardedCount, expectedContent,
  }) => {
    const currentStore = makeStore();
    await currentStore.save({
      systemPrompt: 'old prompt',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'second' },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-old', content: 'tool output' }] },
      ],
      toolsForLLM: [],
    });

    const result = await performRegimeSwitch({
      strategy, newSystemPrompt: `new-${strategy}`, currentStore,
      dialogStoreFactory: makeStore, toolsForLLM: [], systemFs: fs, audit,
    });

    expect(result).toMatchObject({ inheritedCount, discardedCount });
    const loaded = await result.newStore.load();
    expect(loaded.source).toBe('current');
    expect(loaded.session.systemPrompt).toBe(`new-${strategy}`);
    const persistedContent = loaded.session.messages.map(message =>
      typeof message.content === 'string'
        ? message.content
        : message.content.map(block => 'content' in block ? block.content : block.type).join(''));
    expect(persistedContent).toEqual(expectedContent);
    expect(await currentStore.listArchives()).toHaveLength(1);
  });

  // @verifies DialogStore-REGIME-SWITCH
  it('does not invoke the removed onSwitchComplete callback', async () => {
    const currentStore = makeStore();
    await currentStore.save({
      systemPrompt: 'old prompt', messages: [{ role: 'user', content: 'msg1' }], toolsForLLM: [],
    });
    const newStore = makeStore();
    const strayCallback = vi.fn().mockResolvedValue(undefined);
    const optsWithStrayCallback = {
      strategy: 'all', newSystemPrompt: 'new prompt', currentStore,
      dialogStoreFactory: () => newStore, toolsForLLM: [], systemFs: fs, audit,
      onSwitchComplete: strayCallback,
    } as unknown as Parameters<typeof performRegimeSwitch>[0];

    const result = await performRegimeSwitch(optsWithStrayCallback);

    expect(result.newStore).toBe(newStore);
    expect(strayCallback).not.toHaveBeenCalled();
    expect((await result.newStore.load()).session.messages).toEqual([{ role: 'user', content: 'msg1' }]);
  });
});
