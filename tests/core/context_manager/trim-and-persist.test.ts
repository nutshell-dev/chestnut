import { describe, it, expect, vi } from 'vitest';
import { trimAndPersist, type TriggerKind } from '../../../src/core/context_manager/trim-and-persist.js';
import { CONTEXT_TRIM_ARCHIVED, CONTEXT_TRIM_COMPLETED, CONTEXT_TRIM_FAILED } from '../../../src/core/context_manager/audit-events.js';
import { ContextTrimPersistError } from '../../../src/core/context_manager/errors.js';
import {
  buildProactiveTrimPolicy,
  buildReactiveTrimPolicy,
} from '../../../src/core/context_manager/trim-v2.js';
import * as trimV2Module from '../../../src/core/context_manager/trim-v2.js';
import type { ToolDefinition } from '../../../src/foundation/llm-provider/types.js';
import { estimateMessagesTokens } from '../../../src/foundation/llm-provider/token-estimator.js';
import type { Message } from '../../../src/foundation/dialog-store/index.js';
import type { DialogStore } from '../../../src/foundation/dialog-store/index.js';
import { DialogStore as RealDialogStore } from '../../../src/foundation/dialog-store/store.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { makeAudit as makeRealAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { CONTEXT_TRIM_RECENT_WINDOW_MS } from '../../../src/core/context_manager/constants.js';

const NOW = 1_700_000_000_000;

function makeDialogStore(overrides?: {
  archive?: () => Promise<void>;
  save?: (s: { systemPrompt: string; messages: Message[]; toolsForLLM: ToolDefinition[] }) => Promise<void>;
}): DialogStore {
  return {
    archive: vi.fn(overrides?.archive ?? (async () => {})),
    save: vi.fn(overrides?.save ?? (async () => ({ blockIndexPersisted: true, assignedBlockIds: [] }))),
  } as unknown as DialogStore;
}

function makeAudit(): { write: ReturnType<typeof vi.fn>; events: string[][] } {
  const events: string[][] = [];
  return {
    write: vi.fn((event: string, ...details: string[]) => {
      events.push([event, ...details]);
    }),
    events,
  };
}

function baseInputs(overrides?: Partial<Parameters<typeof trimAndPersist>[0]>): Parameters<typeof trimAndPersist>[0] {
  return {
    messages: [{ role: 'user', content: '测'.repeat(500), addedAt: new Date(NOW).toISOString() } as Message],
    systemPrompt: 'sys',
    toolsForLLM: [],
    contextWindow: 2_000,
    recentWindowMs: CONTEXT_TRIM_RECENT_WINDOW_MS,
    previewBytes: 100,
    dialogStore: makeDialogStore(),
    audit: makeAudit(),
    triggerKind: 'reactive_overflow' as TriggerKind,
    policy: buildReactiveTrimPolicy({ contextWindow: 2_000, explicitMaxTokens: undefined }),
    now: NOW,
    ...overrides,
  };
}

describe('trimAndPersist', () => {
  it('1. 有效下降 → trim + archive + save 全调', async () => {
    const store = makeDialogStore();
    const inputs = baseInputs({
      dialogStore: store,
      contextWindow: 1_000,
      policy: buildReactiveTrimPolicy({ contextWindow: 1_000, explicitMaxTokens: undefined }),
      messages: [
        { role: 'user', origin: 'system', systemSubtype: 'task_result', content: '[system message] ' + '测'.repeat(500), addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() },
        { role: 'user', content: '最近一条', addedAt: new Date(NOW).toISOString() },
      ],
    });
    const result = await trimAndPersist(inputs);

    expect(store.archive).toHaveBeenCalledTimes(1);
    expect(store.save).toHaveBeenCalledTimes(2);
    expect(result.archived).toBe(true);
    expect(result.newMessages).toEqual((store.save as ReturnType<typeof vi.fn>).mock.calls[1][0].messages);
  });

  it('2. no_progress → archive + save 不调', async () => {
    const store = makeDialogStore();
    const inputs = baseInputs({
      dialogStore: store,
      contextWindow: 10,
      policy: buildReactiveTrimPolicy({ contextWindow: 10, explicitMaxTokens: undefined }),
    });
    const result = await trimAndPersist(inputs);
    expect(store.archive).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    expect(result.archived).toBe(false);
    expect(result.status).toBe('policy_conflict');
  });

  it('3. archive 失败 → save 不调、错上抛、emit FAILED(stage=archive)', async () => {
    const archiveErr = new Error('disk full');
    const audit = makeAudit();
    const store = makeDialogStore({
      archive: async () => { throw archiveErr; },
    });
    const inputs = baseInputs({
      dialogStore: store,
      audit,
      contextWindow: 1_000,
      policy: buildReactiveTrimPolicy({ contextWindow: 1_000, explicitMaxTokens: undefined }),
      messages: [
        { role: 'user', origin: 'system', systemSubtype: 'task_result', content: '[system message] ' + '测'.repeat(500), addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() },
        { role: 'user', content: '最近一条', addedAt: new Date(NOW).toISOString() },
      ],
    });
    const failure = trimAndPersist(inputs);
    await expect(failure).rejects.toMatchObject({
      name: 'ContextTrimPersistError',
      stage: 'archive',
      cause: archiveErr,
    });
    expect(store.save).toHaveBeenCalledTimes(1);
    const failed = audit.events.find(e => e[0] === CONTEXT_TRIM_FAILED);
    expect(failed).toBeDefined();
    expect(failed).toContain('stage=archive');
    expect(failed).toContain('trigger_kind=reactive_overflow');
    expect(failed?.join(' ')).toContain('disk full');
  });

  it('4. save 失败 → 错上抛（archive 已生效）、emit FAILED(stage=save)', async () => {
    const saveErr = new Error('write failed');
    const audit = makeAudit();
    let saveCalls = 0;
    const store = makeDialogStore({
      save: async () => {
        saveCalls++;
        if (saveCalls === 2) throw saveErr;
        return { blockIndexPersisted: true, assignedBlockIds: [] };
      },
    });
    const inputs = baseInputs({
      dialogStore: store,
      audit,
      contextWindow: 1_000,
      policy: buildReactiveTrimPolicy({ contextWindow: 1_000, explicitMaxTokens: undefined }),
      messages: [
        { role: 'user', origin: 'system', systemSubtype: 'task_result', content: '[system message] ' + '测'.repeat(500), addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() },
        { role: 'user', content: '最近一条', addedAt: new Date(NOW).toISOString() },
      ],
    });
    await expect(trimAndPersist(inputs)).rejects.toMatchObject({
      name: 'ContextTrimPersistError',
      stage: 'save',
      cause: saveErr,
    });
    expect(store.archive).toHaveBeenCalledTimes(1);
    expect(store.save).toHaveBeenCalledTimes(2);
    const failed = audit.events.find(e => e[0] === CONTEXT_TRIM_FAILED);
    expect(failed).toBeDefined();
    expect(failed).toContain('stage=save');
    expect(failed?.join(' ')).toContain('write failed');
    expect(audit.events.some(event => event[0] === CONTEXT_TRIM_ARCHIVED)).toBe(false);
  });

  it('4b. 裁前 save 失败 → 不归档、不交付候选、emit FAILED(stage=before_save)', async () => {
    const saveErr = new Error('pre-save failed');
    const audit = makeAudit();
    const store = makeDialogStore({ save: async () => { throw saveErr; } });
    const inputs = baseInputs({
      dialogStore: store,
      audit,
      contextWindow: 1_000,
      policy: buildReactiveTrimPolicy({ contextWindow: 1_000, explicitMaxTokens: undefined }),
      messages: [
        { role: 'user', origin: 'system', systemSubtype: 'task_result', content: '[system message] ' + '测'.repeat(500), addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() },
        { role: 'user', content: '最近一条', addedAt: new Date(NOW).toISOString() },
      ],
    });
    await expect(trimAndPersist(inputs)).rejects.toMatchObject({
      name: 'ContextTrimPersistError',
      stage: 'before_save',
      cause: saveErr,
    });
    expect(store.archive).not.toHaveBeenCalled();
    const failed = audit.events.find(e => e[0] === CONTEXT_TRIM_FAILED);
    expect(failed?.join(' ')).toContain('stage=before_save');
  });

  it('6. invalid progress → ContextTrimPersistError stage=invalid_progress（CM-D7）、emit FAILED(stage=invalid_progress)', async () => {
    vi.spyOn(trimV2Module, 'trimV2').mockReturnValue({
      outcome: { status: 'target_reached', before: 10, after: 20, newMessages: [] },
      droppedMessages: [],
      metrics: {
        droppedSystemMessages: 0,
        collapsedSystemMessages: 0,
        collapsedToolResults: 0,
        collapsedToolUseFields: 0,
        collapsedTextBlocks: 0,
        collapsedThinkingBlocks: 0,
        supersededRedundantResults: 0,
        summaryMessageInjected: false,
      },
    } as unknown as ReturnType<typeof trimV2>);
    const audit = makeAudit();
    const store = makeDialogStore();
    const inputs = baseInputs({ dialogStore: store, audit });

    await expect(trimAndPersist(inputs)).rejects.toMatchObject({
      name: 'ContextTrimPersistError',
      stage: 'invalid_progress',
    });
    expect(store.archive).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    const failed = audit.events.find(e => e[0] === CONTEXT_TRIM_FAILED);
    expect(failed).toBeDefined();
    expect(failed).toContain('stage=invalid_progress');
    vi.restoreAllMocks();
  });

  it('5. trigger_kind = reactive_overflow → audit ARCHIVED 含 reactive', async () => {
    const audit = makeAudit();
    const inputs = baseInputs({
      audit,
      triggerKind: 'reactive_overflow',
      contextWindow: 1_000,
      policy: buildReactiveTrimPolicy({ contextWindow: 1_000, explicitMaxTokens: undefined }),
      messages: [
        { role: 'user', origin: 'system', systemSubtype: 'task_result', content: '[system message] ' + '测'.repeat(500), addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() },
        { role: 'user', content: '最近一条', addedAt: new Date(NOW).toISOString() },
      ],
    });
    await trimAndPersist(inputs);
    const archived = audit.events.find(e => e[0] === CONTEXT_TRIM_ARCHIVED);
    expect(archived).toBeDefined();
    expect(archived).toContain('trigger_kind=reactive_overflow');
  });

  it('6. trigger_kind = proactive_cache_idle', async () => {
    const audit = makeAudit();
    const inputs = baseInputs({
      audit,
      triggerKind: 'proactive_cache_idle',
      contextWindow: 1_000,
      policy: buildProactiveTrimPolicy(1_000),
      messages: [
        { role: 'user', origin: 'system', systemSubtype: 'task_result', content: '[system message] ' + '测'.repeat(500), addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() },
        { role: 'user', content: '最近一条', addedAt: new Date(NOW).toISOString() },
      ],
    });
    await trimAndPersist(inputs);
    const archived = audit.events.find(e => e[0] === CONTEXT_TRIM_ARCHIVED);
    expect(archived).toContain('trigger_kind=proactive_cache_idle');
  });

  it('9. trimV2 空操作 → archive + save 不调、archived=false', async () => {
    const store = makeDialogStore();
    const inputs = baseInputs({ dialogStore: store });
    const result = await trimAndPersist(inputs);

    expect(store.archive).not.toHaveBeenCalled();
    expect(store.save).not.toHaveBeenCalled();
    expect(result.archived).toBe(false);
    expect(result.newMessages.length).toBe(inputs.messages.length);
  });

  it('10. 真实 DialogStore：archive 保存完整裁前输入，current 只含提交后的候选', async () => {
    const tempDir = await createTempDir('chestnut-trim-persist-');
    try {
      const fs = createNoFsyncFileSystem(tempDir);
      const { audit } = makeRealAudit();
      const store = new RealDialogStore(fs, 'dialog', audit, 'current.json', 'trim-test');
      const oldSystem = {
        role: 'user' as const,
        origin: 'system' as const,
        systemSubtype: 'task_result',
        content: '[system message] ' + '原文'.repeat(600),
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      };
      const recent = { role: 'user' as const, content: 'recent', addedAt: new Date(NOW).toISOString() };
      const injected = { role: 'user' as const, content: 'new injected', addedAt: new Date(NOW).toISOString() };
      const messages = [oldSystem, recent, injected] as Message[];
      await store.save({ systemPrompt: 'sys', messages: [oldSystem], toolsForLLM: [] });

      const result = await trimAndPersist({
        messages,
        systemPrompt: 'sys',
        toolsForLLM: [],
        measurementCapability: {
          kind: 'message_additive' as const,
          measureFixed: () => ({
            kind: 'estimated' as const, tokens: 10, method: 'legacy-cl100k' as const, reason: 'deterministic-test-meter',
          }),
          measureMessage: (message: Message) => {
            const raw = typeof message.content === 'string'
              ? message.content
              : JSON.stringify(message.content) ?? '';
            return {
              kind: 'estimated' as const,
              tokens: Math.ceil(Buffer.byteLength(raw, 'utf8') / 2),
              method: 'legacy-cl100k' as const,
              reason: 'deterministic-test-meter',
            };
          },
        },
        contextWindow: 1_000,
        recentWindowMs: CONTEXT_TRIM_RECENT_WINDOW_MS,
        previewBytes: 100,
        dialogStore: store,
        audit,
        triggerKind: 'proactive_cache_idle',
        policy: buildProactiveTrimPolicy(1_000),
        now: NOW,
      });

      expect(result.archived).toBe(true);
      const archives = await store.listArchives();
      expect(archives).toHaveLength(1);
      const archived = await store.readArchive(archives[0]);
      expect(archived.messages.map(m => m.content)).toEqual(messages.map(m => m.content));

      const current = await store.load();
      expect(current.source).toBe('current');
      if (current.source === 'current') {
        expect(current.session.messages.some(m => typeof m.content === 'string' && m.content.includes('<...>'))).toBe(true);
        expect(current.session.messages.some(m => m.content === 'new injected')).toBe(true);
        expect(current.session.messages.some(m => m.content === oldSystem.content)).toBe(false);
      }
    } finally {
      await cleanupTempDir(tempDir);
    }
  });

  it('8. now 注入 → newMessages 内 P4 摘要 addedAt 跟随 now', async () => {
    const inputs = baseInputs({
      contextWindow: 1_000,
      policy: buildReactiveTrimPolicy({ contextWindow: 1_000, explicitMaxTokens: undefined }),
      messages: [
        { role: 'user', origin: 'system', systemSubtype: 'task_result', content: '[system message] ' + '测'.repeat(500), addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString() },
        { role: 'user', content: '最近一条', addedAt: new Date(NOW).toISOString() },
      ],
      now: NOW,
    });
    const result = await trimAndPersist(inputs);
    const summary = result.newMessages.find(m => m.systemSubtype === 'context_trim_summary');
    expect(summary).toBeDefined();
    expect(summary!.addedAt).toBe(new Date(NOW).toISOString());
  });
});


describe('trimAndPersist additive measurement lifecycle (phase 2138)', () => {
  it('rebuilds the additive ledger for both trims after blockId assignment', async () => {
    const realTrimV2 = trimV2Module.trimV2;
    const trimSpy = vi.spyOn(trimV2Module, 'trimV2').mockImplementation(realTrimV2);
    const audit = makeAudit();
    let saveCalls = 0;
    const store = makeDialogStore({
      save: async () => {
        saveCalls++;
        return {
          blockIndexPersisted: true,
          assignedBlockIds: saveCalls === 1
            ? [{ messageIndex: 0, blockIndex: 0, blockId: 'phase2138-assigned-block', shortId: 'phase2138' }]
            : [],
        };
      },
    });
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [{ type: 'text', text: `assistant ${'测'.repeat(400)}` }],
        addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
      },
      { role: 'user', content: 'recent', addedAt: new Date(NOW).toISOString() },
    ];
    const measureFixed = vi.fn(() => ({
      kind: 'estimated' as const, tokens: 0, method: 'legacy-cl100k' as const, reason: 'test',
    }));
    const measureMessage = vi.fn((message: Message) => ({
      kind: 'estimated' as const, tokens: estimateMessagesTokens([message]),
      method: 'legacy-cl100k' as const, reason: 'test',
    }));
    const measureComplete = vi.fn((candidate: readonly Message[]) => ({
      kind: 'estimated' as const,
      tokens: estimateMessagesTokens(candidate),
      method: 'legacy-cl100k' as const,
      reason: 'baseline',
    }));
    const measurementCapability = { kind: 'message_additive' as const, measureFixed, measureMessage };

    try {
      const result = await trimAndPersist(baseInputs({
        messages,
        dialogStore: store,
        audit,
        policy: buildProactiveTrimPolicy(200),
        measurementCapability,
        measureComplete,
      }));

      expect(result.archived).toBe(true);
      expect(trimSpy).toHaveBeenCalledTimes(2);
      expect(trimSpy.mock.calls[0][1].measurementCapability).toBe(measurementCapability);
      expect(trimSpy.mock.calls[1][1].measurementCapability).toBe(measurementCapability);
      const secondTrimMessages = trimSpy.mock.calls[1][0];
      expect(secondTrimMessages[0].content).toEqual([
        expect.objectContaining({ type: 'text', blockId: 'phase2138-assigned-block' }),
      ]);
      const measuredBlockIds = measureMessage.mock.calls.flatMap(([message]) =>
        typeof message.content === 'string' ? [] : message.content.map(block => block.blockId));
      expect(measuredBlockIds).toContain('phase2138-assigned-block');
      expect(measureComplete).not.toHaveBeenCalled();
      expect(store.save).toHaveBeenCalledTimes(2);
      expect(store.archive).toHaveBeenCalledTimes(1);
      expect(result.newMessages).toEqual((store.save as ReturnType<typeof vi.fn>).mock.calls[1][0].messages);
      const completed = audit.events.filter(([event]) => event === CONTEXT_TRIM_COMPLETED);
      expect(completed).toHaveLength(2);
      expect(completed.every(event => event.includes('token_count_mode=message_ledger'))).toBe(true);
    } finally {
      trimSpy.mockRestore();
    }
  });
});


describe('Phase 2149 real DialogStore failure recovery', () => {
  async function makeFixture() {
    const tempDir = await createTempDir('chestnut-phase2149-persist-');
    const fs = createNoFsyncFileSystem(tempDir);
    const { audit, events } = makeRealAudit();
    const store = new RealDialogStore(fs, 'dialog', audit, 'current.json', 'trim-test');
    const oldSystem: Message = {
      role: 'user', origin: 'system', systemSubtype: 'task_result',
      content: '[system message] ' + '原文'.repeat(600),
      addedAt: new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 1).toISOString(),
    };
    const recent: Message = { role: 'user', content: 'recent', addedAt: new Date(NOW).toISOString() };
    const injected: Message = { role: 'user', content: 'not yet persisted', addedAt: new Date(NOW).toISOString() };
    const messages = [oldSystem, recent, injected];
    await store.save({ systemPrompt: 'sys', messages: [oldSystem], toolsForLLM: [] });
    const inputs = baseInputs({
      messages,
      dialogStore: store,
      audit,
      triggerKind: 'proactive_cache_idle',
      policy: buildProactiveTrimPolicy(1_000),
    });
    return { tempDir, fs, audit, events, store, oldSystem, recent, injected, messages, inputs };
  }

  it('same-parameter tool results keep distinct identities through archive and reload', async () => {
    const fixture = await makeFixture();
    try {
      const old = (offset: number) => new Date(NOW - CONTEXT_TRIM_RECENT_WINDOW_MS - 10 + offset).toISOString();
      const turn = (id: string, body: string, offset: number): Message[] => [
        { role: 'user', origin: 'user', content: `request ${id}`, addedAt: old(offset) },
        { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read', input: { path: '/same' } }], addedAt: old(offset + 1) },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: `${body} ${'测'.repeat(500)}` }], addedAt: old(offset + 2) },
      ];
      const messages = [
        ...turn('archive-a', 'result-a', 0),
        ...turn('archive-b', 'result-b', 3),
        { role: 'user', origin: 'user', content: 'anchor', addedAt: new Date(NOW).toISOString() },
      ];
      const originalContents = messages.map(message => JSON.parse(JSON.stringify(message.content)) as Message['content']);

      const result = await trimAndPersist({
        ...fixture.inputs,
        messages,
        contextWindow: 1_000,
        policy: buildProactiveTrimPolicy(1_000),
      });

      expect(result.archived).toBe(true);
      const archives = await fixture.store.listArchives();
      const archived = await fixture.store.readArchive(archives[0]);
      const withoutBlockIds = (content: Message['content']) => Array.isArray(content)
        ? content.map(block => Object.fromEntries(Object.entries(block).filter(([key]) => key !== 'blockId')))
        : content;
      expect(archived.messages.map(message => withoutBlockIds(message.content))).toEqual(originalContents);
      const archivedResults = archived.messages.flatMap(message => Array.isArray(message.content)
        ? message.content.flatMap(block => block.type === 'tool_result' ? [block] : [])
        : []);
      expect(archivedResults.map(block => block.tool_use_id)).toEqual(['archive-a', 'archive-b']);
      expect(archivedResults.every(block => typeof block.blockId === 'string')).toBe(true);
      const current = await fixture.store.load();
      const results = current.session?.messages.flatMap(message => Array.isArray(message.content)
        ? message.content.flatMap(block => block.type === 'tool_result' ? [block] : [])
        : []) ?? [];
      expect(results.map(block => block.tool_use_id)).toEqual(['archive-a', 'archive-b']);
      expect(results.map(block => block.blockId)).toHaveLength(2);
      expect(new Set(results.map(block => block.blockId)).size).toBe(2);
      expect(results[0].content).toContain('result-a');
      expect(results[1].content).toContain('result-b');
    } finally {
      await cleanupTempDir(fixture.tempDir);
    }
  });

  it('candidate_save failure reloads the exact active input from archive without a success audit', async () => {
    const fixture = await makeFixture();
    try {
      let saveCalls = 0;
      const saveError = new Error('candidate disk failure');
      const failingStore = {
        archive: () => fixture.store.archive(),
        save: async (snapshot: Parameters<RealDialogStore['save']>[0]) => {
          saveCalls++;
          if (saveCalls === 2) throw saveError;
          return fixture.store.save(snapshot);
        },
      };

      await expect(trimAndPersist({ ...fixture.inputs, dialogStore: failingStore })).rejects.toMatchObject({
        name: 'ContextTrimPersistError', stage: 'save', cause: saveError,
      });

      expect(await fixture.store.hasCurrent()).toBe(false);
      const reloaded = await new RealDialogStore(
        fixture.fs, 'dialog', fixture.audit, 'current.json', 'trim-test',
      ).load();
      expect(reloaded.source).toBe('archive');
      expect(reloaded.session?.messages.map(message => message.content)).toEqual(
        fixture.messages.map(message => message.content),
      );
      expect(reloaded.session?.messages.some(message => message.content === 'not yet persisted')).toBe(true);
      expect(reloaded.session?.messages.some(message => message.systemSubtype === 'context_trim_summary')).toBe(false);
      expect(fixture.events.some(event => event[0] === CONTEXT_TRIM_ARCHIVED)).toBe(false);
      expect(fixture.events.some(event => event[0] === CONTEXT_TRIM_FAILED && event.includes('stage=save'))).toBe(true);
    } finally {
      await cleanupTempDir(fixture.tempDir);
    }
  });

  it('archive failure leaves the complete before snapshot as current and emits no success audit', async () => {
    const fixture = await makeFixture();
    try {
      const archiveError = new Error('archive disk failure');
      const failingStore = {
        archive: async () => { throw archiveError; },
        save: (snapshot: Parameters<RealDialogStore['save']>[0]) => fixture.store.save(snapshot),
      };

      await expect(trimAndPersist({ ...fixture.inputs, dialogStore: failingStore })).rejects.toMatchObject({
        name: 'ContextTrimPersistError', stage: 'archive', cause: archiveError,
      });

      const reloaded = await fixture.store.load();
      expect(reloaded.source).toBe('current');
      expect(reloaded.session?.messages.map(message => message.content)).toEqual(
        fixture.messages.map(message => message.content),
      );
      expect(await fixture.store.listArchives()).toEqual([]);
      expect(fixture.events.some(event => event[0] === CONTEXT_TRIM_ARCHIVED)).toBe(false);
    } finally {
      await cleanupTempDir(fixture.tempDir);
    }
  });

  it('before_save failure preserves the previous current and creates no archive', async () => {
    const fixture = await makeFixture();
    try {
      const saveError = new Error('before disk failure');
      const failingStore = {
        archive: () => fixture.store.archive(),
        save: async () => { throw saveError; },
      };

      await expect(trimAndPersist({ ...fixture.inputs, dialogStore: failingStore })).rejects.toMatchObject({
        name: 'ContextTrimPersistError', stage: 'before_save', cause: saveError,
      });

      const reloaded = await fixture.store.load();
      expect(reloaded.source).toBe('current');
      expect(reloaded.session?.messages.map(message => message.content)).toEqual([fixture.oldSystem.content]);
      expect(await fixture.store.listArchives()).toEqual([]);
      expect(fixture.events.some(event => event[0] === CONTEXT_TRIM_ARCHIVED)).toBe(false);
    } finally {
      await cleanupTempDir(fixture.tempDir);
    }
  });
});
