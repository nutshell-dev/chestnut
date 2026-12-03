import { fixtureCompletionGate } from './completion-gate-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as fsSync from 'fs';
import * as path from 'path';
import { runRandomDream, type RandomDreamOptions } from '../../../src/core/memory/random-dream.js';
import { prepareRandomDreamInputFixture } from './random-dream-prepare-fixture.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createClawTopology } from '../../../src/core/claw-topology/index.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { MEMORY_AUDIT_EVENTS } from '../../../src/core/memory/audit-events.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => { resolve = r; });
  return { promise, resolve };
}

async function createArchive(root: string, id: string) {
  await fs.mkdir(path.join(root, 'claws', 'claw-1', 'contract', 'archive', id), { recursive: true });
}

function notification(taskId: string) {
  return {
    deliveryId: `random-dream:${taskId}`,
    taskId,
    outputPath: `memory/dream-outputs/${taskId}.txt`,
    outputCount: 1,
    completedContractIds: [],
    createdAt: Date.now(),
  };
}

describe('random-dream cancellation admission', () => {
  let root: string;
  let motionDir: string;

  beforeEach(async () => {
    root = await createTempDir();
    motionDir = path.join(root, 'motion');
    await fs.mkdir(path.join(motionDir, 'inbox', 'pending'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(root);
  });

  function fixture(overrides: Partial<RandomDreamOptions> = {}) {
    const fileSystem = new NodeFileSystem({ baseDir: root });
    const schedule = vi.fn();
    const prepareSubagentInput = vi.fn(prepareRandomDreamInputFixture);
    const opts: RandomDreamOptions = {
      clawTopology: createClawTopology({ fs: fileSystem, chestnutRoot: root, motionDir }),
      motionDir: motionDir as RandomDreamOptions['motionDir'],
      taskSystem: { schedule } as unknown as RandomDreamOptions['taskSystem'],
      prepareSubagentInput,
      fs: fileSystem,
      motionFs: new NodeFileSystem({ baseDir: motionDir }),
    get completionGate() { return fixtureCompletionGate(this.motionFs); },
      audit: makeMockAudit(),
      notifyMotion: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
    return { opts, schedule, prepareSubagentInput };
  }

  it('pre-cancelled direct entry does not load, prepare, or schedule', async () => {
    const controller = new AbortController();
    controller.abort();
    const { opts, schedule, prepareSubagentInput } = fixture({ signal: controller.signal });
    const read = vi.spyOn(opts.fs, 'readSync');

    await runRandomDream(opts);

    expect(read).not.toHaveBeenCalled();
    expect(prepareSubagentInput).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('stops after an in-flight progress query and does not visit the next candidate', async () => {
    await createArchive(root, 'contract-1');
    await createArchive(root, 'contract-2');
    const controller = new AbortController();
    const started = deferred();
    const release = deferred();
    const getContractProgress = vi.fn(async () => {
      started.resolve();
      await release.promise;
      controller.abort(new Error('stop discovery'));
      return { subtasks: {} };
    });
    const { opts, schedule, prepareSubagentInput } = fixture({
      signal: controller.signal,
      getContractProgress: getContractProgress as RandomDreamOptions['getContractProgress'],
    });

    const running = runRandomDream(opts);
    await started.promise;
    release.resolve();
    await running;

    expect(getContractProgress).toHaveBeenCalledOnce();
    expect(prepareSubagentInput).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect(fsSync.existsSync(path.join(root, '.random-dream-state.json'))).toBe(false);
  });

  it('re-checks after synchronous preparation and after the scheduled audit', async () => {
    await createArchive(root, 'contract-1');
    const prepareController = new AbortController();
    const first = fixture({ signal: prepareController.signal });
    first.prepareSubagentInput.mockImplementation(declaration => {
      prepareController.abort(new Error('stop prepare'));
      return prepareRandomDreamInputFixture(declaration);
    });

    await runRandomDream(first.opts);
    expect(first.schedule).not.toHaveBeenCalled();

    const auditController = new AbortController();
    const audit = makeMockAudit();
    vi.mocked(audit.write).mockImplementation((event, ...cols) => {
      if (event === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_JOB && cols.includes('step=scheduled')) {
        auditController.abort(new Error('stop audit'));
      }
    });
    const second = fixture({ signal: auditController.signal, audit });

    await runRandomDream(second.opts);
    expect(second.prepareSubagentInput).not.toHaveBeenCalled();
    expect(second.schedule).not.toHaveBeenCalled();
  });

  it('finishes the current outbox item but does not start the next one', async () => {
    await fs.writeFile(path.join(root, '.random-dream-state.json'), JSON.stringify({
      completedContractIds: [],
      pendingNotifications: [notification('task-1'), notification('task-2')],
    }));
    const controller = new AbortController();
    const sending = deferred();
    const release = deferred();
    const notifyMotion = vi.fn(async () => {
      sending.resolve();
      controller.abort(new Error('stop outbox'));
      await release.promise;
    });
    const { opts, schedule } = fixture({ signal: controller.signal, notifyMotion });

    const running = runRandomDream(opts);
    await sending.promise;
    release.resolve();
    await running;

    expect(notifyMotion).toHaveBeenCalledOnce();
    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingNotifications.map((n: { taskId: string }) => n.taskId)).toEqual(['task-2']);
    expect(schedule).not.toHaveBeenCalled();
  });

  it('persists dropped state for the current sweep entry and retains the next entry', async () => {
    const now = Date.now();
    await fs.writeFile(path.join(root, '.random-dream-state.json'), JSON.stringify({
      completedContractIds: [],
      pendingLateSettle: ['task-1', 'task-2'].map(taskId => ({
        taskId,
        scheduledAt: now - 1000,
        expectedTimeoutAt: now + 1000,
        contractIds: [],
      })),
    }));
    for (const taskId of ['task-1', 'task-2']) {
      const dir = path.join(motionDir, 'tasks', 'queues', 'results', taskId);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'result.txt'), 'done');
      await fs.writeFile(path.join(dir, 'daemon.log'), 'no output');
    }
    const controller = new AbortController();
    const { opts, schedule } = fixture({ signal: controller.signal });
    const originalRead = opts.motionFs.readSync.bind(opts.motionFs);
    vi.spyOn(opts.motionFs, 'readSync').mockImplementation(file => {
      const content = originalRead(file);
      if (file.includes('task-1')) controller.abort(new Error('stop sweep'));
      return content;
    });

    await runRandomDream(opts);

    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle.map((p: { taskId: string }) => p.taskId)).toEqual(['task-2']);
    expect(schedule).not.toHaveBeenCalled();
  });
});
