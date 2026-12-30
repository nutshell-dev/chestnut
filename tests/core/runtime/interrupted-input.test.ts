/**
 * Phase 2476 Step H: interrupted selected-input persistence through real
 * DialogStore sessions, including cold restart and failure/retry convergence.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Runtime } from '../../../src/core/runtime/index.js';
import type { Message } from '../../../src/foundation/dialog-store/index.js';
import { writeInboxAsync } from '../../../src/foundation/messaging/index.js';
import { makeRuntimeDeps } from '../../helpers/runtime-deps.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createMockLLMConfig } from '../_runtime-test-helpers.js';

const ADDED_AT = '2026-12-30T00:00:00.000Z';

function input(
  id: string,
  text: string,
  overrides: Partial<Message> = {},
): Message {
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    origin: 'user',
    addedAt: ADDED_AT,
    inboxId: id,
    ...overrides,
  };
}

function batch(): Message[] {
  return [
    input('a', 'A'),
    input('b', 'B', { origin: 'system', systemSubtype: 'task_result' }),
    input('c', 'C'),
  ];
}

describe('Runtime.ensureInterruptedInputs (Phase 2476 Step H)', () => {
  let tempDir: string;
  let clawDir: string;
  const runtimes: Runtime[] = [];

  beforeEach(async () => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tempDir = path.join(tmpdir(), `chestnut-interrupted-input-${randomUUID()}`);
    clawDir = path.join(tempDir, 'claws', 'interrupted-claw');
    await fs.mkdir(clawDir, { recursive: true });
  });

  afterEach(async () => {
    for (const runtime of runtimes.splice(0).reverse()) {
      await runtime.stop().catch(() => { /* best-effort test cleanup */ });
    }
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function openRuntime() {
    const deps = await makeRuntimeDeps({
      clawId: 'interrupted-claw',
      clawDir,
      fsFactory: createNoFsyncFileSystem,
    });
    const runtime = new Runtime({
      clawId: 'interrupted-claw',
      clawDir,
      llmConfig: createMockLLMConfig(),
      idleTimeoutMs: 0,
      dependencies: deps,
    });
    runtimes.push(runtime);
    await runtime.initialize();
    return { runtime, deps };
  }

  async function seed(
    deps: Awaited<ReturnType<typeof makeRuntimeDeps>>,
    messages: Message[],
    overrides: { systemPrompt?: string; trace_id?: Parameters<typeof deps.sessionManager.save>[0]['trace_id'] } = {},
  ) {
    await deps.sessionManager.save({
      systemPrompt: overrides.systemPrompt ?? 'persisted-system-prompt',
      messages,
      toolsForLLM: [],
      ...(overrides.trace_id !== undefined ? { trace_id: overrides.trace_id } : {}),
    });
  }

  async function readMessages(deps: Awaited<ReturnType<typeof makeRuntimeDeps>>) {
    const loaded = await deps.sessionManager.load();
    if (loaded.source === 'io_error') throw new Error(loaded.error);
    return loaded.session.messages;
  }

  it('saves ABC once into an empty session, converges after reopen, and never calls a model', async () => {
    const first = await openRuntime();
    const processTurn = vi.spyOn(first.runtime, 'processTurn');
    const stream = vi.spyOn(first.deps.llmOrchestrator, 'stream');
    const selected = batch();

    await expect(first.runtime.ensureInterruptedInputs(selected)).resolves.toEqual([
      { id: 'a', state: 'saved' },
      { id: 'b', state: 'saved' },
      { id: 'c', state: 'saved' },
    ]);
    expect((await readMessages(first.deps)).map(message => message.inboxId)).toEqual(['a', 'b', 'c']);
    expect(processTurn).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    await first.runtime.stop();

    const reopened = await openRuntime();
    const save = vi.spyOn(reopened.deps.sessionManager, 'save');
    const reopenedStream = vi.spyOn(reopened.deps.llmOrchestrator, 'stream');
    await expect(reopened.runtime.ensureInterruptedInputs(selected)).resolves.toEqual([
      { id: 'a', state: 'present' },
      { id: 'b', state: 'present' },
      { id: 'c', state: 'present' },
    ]);
    expect(save).not.toHaveBeenCalled();
    expect(reopenedStream).not.toHaveBeenCalled();
    const persisted = await readMessages(reopened.deps);
    for (const id of ['a', 'b', 'c']) {
      expect(persisted.filter(message => message.inboxId === id)).toHaveLength(1);
    }
  });

  it('reuses exact mixed user/system messages and ignores only assigned block IDs', async () => {
    const { runtime, deps } = await openRuntime();
    const selected = batch();
    const persisted = structuredClone(selected);
    (persisted[1].content as Array<{ blockId?: string }>)[0].blockId = 'assigned-by-dialog-store';
    await seed(deps, persisted);
    const save = vi.spyOn(deps.sessionManager, 'save');

    await expect(runtime.ensureInterruptedInputs(selected)).resolves.toEqual([
      { id: 'a', state: 'present' },
      { id: 'b', state: 'present' },
      { id: 'c', state: 'present' },
    ]);
    expect(save).not.toHaveBeenCalled();
    expect((await readMessages(deps))[1]).toMatchObject({
      origin: 'system', systemSubtype: 'task_result', inboxId: 'b',
    });
  });

  it('appends only a missing suffix and never treats equal text under another ID as evidence', async () => {
    const { runtime, deps } = await openRuntime();
    const selected = batch();
    await seed(deps, [input('other-b', 'B'), selected[0]]);
    const save = vi.spyOn(deps.sessionManager, 'save');

    await expect(runtime.ensureInterruptedInputs(selected)).resolves.toEqual([
      { id: 'a', state: 'present' },
      { id: 'b', state: 'saved' },
      { id: 'c', state: 'saved' },
    ]);
    expect(save).toHaveBeenCalledTimes(1);
    expect((await readMessages(deps)).map(message => message.inboxId)).toEqual([
      'other-b', 'a', 'b', 'c',
    ]);
  });

  it('uses adjacent same-batch anchors for an interior gap without disturbing history', async () => {
    const { runtime, deps } = await openRuntime();
    const selected = batch();
    const history: Message = { role: 'assistant', content: 'earlier answer' };
    await seed(deps, [history, selected[0], selected[2]]);

    await expect(runtime.ensureInterruptedInputs(selected)).resolves.toEqual([
      { id: 'a', state: 'present' },
      { id: 'b', state: 'saved' },
      { id: 'c', state: 'present' },
    ]);
    const persisted = await readMessages(deps);
    expect(persisted[0]).toEqual(history);
    expect(persisted.slice(1).map(message => message.inboxId)).toEqual(['a', 'b', 'c']);
  });

  it('refuses to append an old suffix after newer dialog progress', async () => {
    const { runtime, deps } = await openRuntime();
    const selected = batch();
    await seed(deps, [selected[0], input('newer', 'newer request')]);
    const save = vi.spyOn(deps.sessionManager, 'save');

    await expect(runtime.ensureInterruptedInputs(selected)).rejects.toThrow('newer dialog progress');
    expect(save).not.toHaveBeenCalled();
    expect((await readMessages(deps)).map(message => message.inboxId)).toEqual(['a', 'newer']);
  });

  it('refuses an ambiguous non-prefix gap and does not split tool progress', async () => {
    const { runtime, deps } = await openRuntime();
    const selected = batch();
    const toolProgress = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tool-1', name: 'lookup', input: {} }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'result' }],
      },
    ] as unknown as Message[];
    await seed(deps, [selected[0], ...toolProgress, selected[2]]);
    const save = vi.spyOn(deps.sessionManager, 'save');

    await expect(runtime.ensureInterruptedInputs(selected)).rejects.toThrow('anchors are not adjacent');
    expect(save).not.toHaveBeenCalled();
    expect(await readMessages(deps)).toHaveLength(4);
  });

  it('rejects an active dialog transaction and succeeds after its cleanup', async () => {
    const { runtime, deps } = await openRuntime();
    await deps.sessionManager.beginTurn();
    const save = vi.spyOn(deps.sessionManager, 'save');

    await expect(runtime.ensureInterruptedInputs(batch())).rejects.toThrow('transaction is active');
    expect(save).not.toHaveBeenCalled();

    await deps.sessionManager.rollbackTurn('test cleanup');
    await expect(runtime.ensureInterruptedInputs(batch())).resolves.toEqual([
      { id: 'a', state: 'saved' },
      { id: 'b', state: 'saved' },
      { id: 'c', state: 'saved' },
    ]);
  });

  it('propagates a write failure and a later retry saves each ID once', async () => {
    const { runtime, deps } = await openRuntime();
    const save = vi.spyOn(deps.sessionManager, 'save').mockRejectedValueOnce(new Error('write failed'));

    await expect(runtime.ensureInterruptedInputs(batch())).rejects.toThrow('write failed');
    await expect(runtime.ensureInterruptedInputs(batch())).resolves.toEqual([
      { id: 'a', state: 'saved' },
      { id: 'b', state: 'saved' },
      { id: 'c', state: 'saved' },
    ]);
    expect(save).toHaveBeenCalledTimes(2);
    expect((await readMessages(deps)).map(message => message.inboxId)).toEqual(['a', 'b', 'c']);
  });

  it('does not claim success when the post-save read fails; retry reuses the persisted batch', async () => {
    const { runtime, deps } = await openRuntime();
    const realLoad = deps.sessionManager.load.bind(deps.sessionManager);
    const load = vi.spyOn(deps.sessionManager, 'load');
    load.mockImplementationOnce(realLoad).mockResolvedValueOnce({
      source: 'io_error', error: 'reread failed', session: null,
    });
    const save = vi.spyOn(deps.sessionManager, 'save');

    await expect(runtime.ensureInterruptedInputs(batch())).rejects.toThrow('reread failed after save');
    expect(save).toHaveBeenCalledTimes(1);

    await expect(runtime.ensureInterruptedInputs(batch())).resolves.toEqual([
      { id: 'a', state: 'present' },
      { id: 'b', state: 'present' },
      { id: 'c', state: 'present' },
    ]);
    expect(save).toHaveBeenCalledTimes(1);
    expect((await readMessages(deps)).map(message => message.inboxId)).toEqual(['a', 'b', 'c']);
  });

  it('rejects same-ID/different-body evidence and accepts the actual persisted projection', async () => {
    const { runtime, deps } = await openRuntime();
    const persisted = input('a', 'persisted body');
    await seed(deps, [persisted]);
    const save = vi.spyOn(deps.sessionManager, 'save');

    await expect(runtime.ensureInterruptedInputs([input('a', 'conflicting body')]))
      .rejects.toThrow('conflicts with its selected projection');
    await expect(runtime.ensureInterruptedInputs([persisted])).resolves.toEqual([
      { id: 'a', state: 'present' },
    ]);
    expect(save).not.toHaveBeenCalled();
    expect((await readMessages(deps))[0].content).toMatchObject(persisted.content);
  });

  it('preserves the valid session prompt, tools and trace, and records both save results', async () => {
    const { runtime, deps } = await openRuntime();
    const traceId = '0123456789abcdef' as NonNullable<Parameters<typeof deps.sessionManager.save>[0]['trace_id']>;
    await seed(deps, [batch()[0]], { trace_id: traceId });
    const save = vi.spyOn(deps.sessionManager, 'save');
    const audit = vi.spyOn(deps.auditWriter, 'write');

    await runtime.ensureInterruptedInputs(batch());

    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      systemPrompt: 'persisted-system-prompt',
      toolsForLLM: [],
      trace_id: traceId,
    }));
    expect(audit).toHaveBeenCalledWith(
      'runtime_interrupted_inputs_saved',
      'main_snapshot_verified=true',
      'block_index_persisted=true',
      'saved_count=2',
    );
  });

  it('ackInterruptedInput uses the live reader, preserves the original failure, and retries the same handle', async () => {
    const { runtime, deps } = await openRuntime();
    await writeInboxAsync(deps.systemFs, '.', {
      id: 'a',
      type: 'user_chat',
      from: 'user',
      to: 'interrupted-claw',
      content: 'A',
      priority: 'normal',
      timestamp: ADDED_AT,
    }, deps.auditWriter);
    const delivered = await deps.inboxReader.drainAndDeliver();
    expect(delivered.handles).toHaveLength(1);
    const handle = delivered.handles[0];
    const failure = new Error('injected ack failure');
    const ack = vi.spyOn(deps.inboxReader, 'ack').mockRejectedValueOnce(failure);

    await expect(runtime.ackInterruptedInput(handle)).rejects.toBe(failure);
    await expect(runtime.ackInterruptedInput(handle)).resolves.toBeUndefined();

    expect(ack).toHaveBeenCalledTimes(2);
    expect(ack.mock.calls[0][0]).toBe(handle);
    expect(ack.mock.calls[1][0]).toBe(handle);
    expect(await deps.inboxReader.byId('a', 'inspect')).toMatchObject({ kind: 'done' });
  });

  it('reports a false block-index result without denying the persisted main snapshot', async () => {
    const { runtime, deps } = await openRuntime();
    const realSave = deps.sessionManager.save.bind(deps.sessionManager);
    vi.spyOn(deps.sessionManager, 'save').mockImplementation(async snapshot => ({
      ...(await realSave(snapshot)),
      blockIndexPersisted: false,
    }));
    const audit = vi.spyOn(deps.auditWriter, 'write');

    await expect(runtime.ensureInterruptedInputs([input('a', 'A')])).resolves.toEqual([
      { id: 'a', state: 'saved' },
    ]);
    expect(audit).toHaveBeenCalledWith(
      'runtime_interrupted_inputs_saved',
      'main_snapshot_verified=true',
      'block_index_persisted=false',
      'saved_count=1',
    );
  });
});
