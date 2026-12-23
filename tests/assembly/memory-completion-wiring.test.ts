// Fixture execution guard only; explicit barriers and terminal observations control ordering.
/**
 * Phase 2296 Step R2: Assembly binds Memory's completion/log capabilities to
 * the motion system root, not the chestnut instance root.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SUBAGENT_DEFAULT_TIMEOUT_MS, SUBAGENT_LONG_TIMEOUT_MS } from '../helpers/test-timeouts.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { NodeFileSystem } from '../../src/foundation/fs/index.js';
import { createMemoryCompletionGate } from '../../src/assembly/motion-addons.js';
import { makeFullTaskId } from '../../src/core/async-task-system/types.js';
import { createTaskCompletionCommitter } from '../../src/core/async-task-system/completion-commit.js';
import { TASKS_QUEUES_PENDING_DIR, TASKS_QUEUES_RESULTS_DIR } from '../../src/core/async-task-system/dirs.js';

const ID = '550e8401-e29b-41d4-a716-446655440811';

describe('Phase 2296 Step R2: Assembly memory wiring', () => {
  let tmpDir: string;
  let motionRoot: string;
  let chestnutRoot: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('phase2296-memory-wiring-');
    motionRoot = path.join(tmpDir, 'motion');
    chestnutRoot = path.join(tmpDir, 'chestnut');
    fs.mkdirSync(path.join(motionRoot, 'tasks/queues/pending'), { recursive: true });
    fs.mkdirSync(path.join(chestnutRoot, TASKS_QUEUES_RESULTS_DIR, ID), { recursive: true });
    fs.writeFileSync(path.join(chestnutRoot, TASKS_QUEUES_RESULTS_DIR, ID, 'daemon.log'), 'DECOY');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  it('the assembly gate reads the motion root record/log and never the chestnut decoy', async () => {
    const motionFs = new NodeFileSystem({ baseDir: motionRoot });
    const task = {
      kind: 'tool' as const,
      id: makeFullTaskId(ID),
      shortId: ID.slice(0, 8) as never,
      toolName: 'exec',
      args: {},
      parentClawDir: motionRoot,
      parentClawId: 'parent',
      createdAt: '2026-12-02T00:00:00.000Z',
      isIdempotent: false,
      maxRetries: 0,
      retryCount: 0,
      completionProtocol: 2 as const,
      deliveryMode: 'foreground' as const,
    };
    fs.writeFileSync(path.join(motionRoot, TASKS_QUEUES_PENDING_DIR, `${ID}.json`), JSON.stringify(task));
    await createTaskCompletionCommitter({ fs: motionFs }).commitTaskCompletion(task, {
      content: 'motion result', isError: false,
    }, { terminal: 'done', disposition: 'returned', delivery: 'foreground' });
    fs.writeFileSync(path.join(motionRoot, TASKS_QUEUES_RESULTS_DIR, ID, 'daemon.log'), 'MOTION LOG');

    const gate = createMemoryCompletionGate(motionFs);
    const read = await gate.reader(ID);
    expect(read.kind).toBe('terminal');
    if (read.kind !== 'terminal') throw new Error('unexpected read');
    expect(read.content?.kind).toBe('available');
    if (read.content?.kind !== 'available') throw new Error('unexpected content');
    expect(read.content.result.content).toBe('motion result');
    const log = await gate.logReader({ runId: ID, resultDir: `tasks/queues/results/${ID}` });
    // No SubAgent execution record exists: it is explicit legacy, and only the
    // motion root log is read.
    expect(log).toEqual({ kind: 'found', text: 'MOTION LOG' });
  });
});

// Capture only the factory return/arguments; its real implementation and both
// real consumers run. This catches a wrong root at the actual Assembly call site.
import * as memoryModule from '../../src/core/memory/index.js';
import { InheritedAccessFixture, fixedText, fixedTool } from '../helpers/inherited-access-fixture.js';
import { waitForTaskResult } from '../../src/core/memory/random-dream.js';

describe('actual Assembly -> Memory normal wait and late settlement', () => {
  it('uses the motion authority in both consumers and preserves unknown evidence', async () => {
    const factory = vi.spyOn(memoryModule, 'createMemorySystem');
    const fixture = await InheritedAccessFixture.create({ ordinary: false, memory: true });
    try {
      const motion = await fixture.root('motion');
      expect(factory).toHaveBeenCalledTimes(1);
      const opts = factory.mock.calls[0][0];
      const memory = factory.mock.results[0].value;
      expect(opts.taskSystem).toBe(motion.taskSystem);
      const report = '[DREAM_OUTPUT contract_id="fixture-contract"]motion-owned output[/DREAM_OUTPUT]';
      const tag = 'memory-factory-result';
      fixture.network.script(tag, [fixedText(report), fixedTool('done', { result: report })]);
      const input = fixture.prepareRootInput(motion, { prompt: `E2E:${tag}`, budget: { timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, maxSteps: 2 } });
      const short = await motion.taskSystem.schedule('subagent', { kind: 'subagent',
        intent: `E2E:${tag}`, timeoutMs: SUBAGENT_LONG_TIMEOUT_MS, parentClawId: 'motion',
        executionInput: { schema_version: 1, input } });
      const id = motion.taskSystem.resolveFullTaskId(short)!;
      const dir = `tasks/queues/results/${id}`;
      await opts.fs.ensureDir(dir);
      await opts.fs.writeAtomic(`${dir}/result.txt`, 'DECOY: chestnut root');
      const result = await waitForTaskResult(opts.completionGate, id, 5_000, 10);
      expect(result.kind).toBe('completed');
      if (result.kind !== 'completed') throw new Error('normal Memory wait failed');
      expect(result.content).toContain(report);
      const pending = { taskId: short, fullTaskId: id, contractIds: ['fixture-contract'],
        scheduledAt: Date.now(), expectedTimeoutAt: Date.now() + SUBAGENT_DEFAULT_TIMEOUT_MS };
      const state = { schema_version: 2, completedContractIds: [], pendingLateSettle: [pending], pendingNotifications: [] };
      // A corrupt owner link must hold the late-settle obligation, even though
      // both result.txt and the wrong-root decoy exist.
      const link = await opts.motionFs.read(`${dir}/execution-link.json`);
      await opts.motionFs.writeAtomic(`${dir}/execution-link.json`, '{broken-link');
      opts.fs.writeAtomicSync('.random-dream-state.json', JSON.stringify(state));
      await memory.runRandomDream();
      expect(JSON.parse(opts.fs.readSync('.random-dream-state.json')).pendingLateSettle).toHaveLength(1);
      expect(await opts.motionFs.exists(`memory/dream-outputs/${id}.txt`)).toBe(false);
      // Restore the real SubAgent identity; never guess its log location.
      await opts.motionFs.writeAtomic(`${dir}/execution-link.json`, link);
      await memory.runRandomDream();
      expect(await opts.motionFs.read(`memory/dream-outputs/${id}.txt`)).toBe('motion-owned output');
      const settled = JSON.parse(opts.fs.readSync('.random-dream-state.json'));
      expect(settled.pendingLateSettle).toEqual([]);
      expect(settled.completedContractIds).toContain('fixture-contract');
      expect(await opts.fs.read(`${dir}/result.txt`)).toBe('DECOY: chestnut root');
    } finally { await fixture.dispose(); factory.mockRestore(); }
  });
});
