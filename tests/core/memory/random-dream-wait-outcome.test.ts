import { fixtureCompletionGate } from './completion-gate-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as path from 'path';
import { runRandomDream, waitForTaskResult, type RandomDreamOptions } from '../../../src/core/memory/random-dream.js';
import { MEMORY_AUDIT_EVENTS } from '../../../src/core/memory/audit-events.js';
import { prepareRandomDreamInputFixture } from './random-dream-prepare-fixture.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createClawTopology } from '../../../src/core/claw-topology/index.js';
import { makeMockAudit } from '../../helpers/audit.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

describe('random-dream wait outcomes', () => {
  it('prioritizes cancellation over a simultaneously visible deadline and result', async () => {
    const controller = new AbortController();
    const reason = new Error('caller stopped waiting');
    controller.abort(reason);
    const motionFs = { existsSync: vi.fn(() => true), readSync: vi.fn(() => 'result') };
    const audit = makeMockAudit();

    const outcome = await waitForTaskResult(
      fixtureCompletionGate(motionFs as never), 'task-1', 0, 10, audit, false, controller.signal,
    );

    expect(outcome).toEqual({ kind: 'cancelled', reason });
    expect(motionFs.existsSync).not.toHaveBeenCalled();
    expect(audit.write).toHaveBeenCalledWith(
      MEMORY_AUDIT_EVENTS.RANDOM_DREAM_WARNING,
      'reason=wait_cancelled',
      expect.stringContaining('caller stopped waiting'),
      'taskId=task-1',
      expect.stringMatching(/^observed_at=\d+$/),
    );
  });

  it('distinguishes a wait deadline before checking the result', async () => {
    const motionFs = { existsSync: vi.fn(() => true), readSync: vi.fn(() => 'result') };
    const audit = makeMockAudit();

    const outcome = await waitForTaskResult(fixtureCompletionGate(motionFs as never), 'task-1', 0, 10, audit, false);

    expect(outcome.kind).toBe('timed_out');
    if (outcome.kind === 'timed_out') expect(outcome.deadlineAt).toBeLessThanOrEqual(Date.now());
    expect(motionFs.existsSync).not.toHaveBeenCalled();
    expect(audit.write).toHaveBeenCalledWith(
      MEMORY_AUDIT_EVENTS.RANDOM_DREAM_WAIT_TIMEOUT,
      'reason=poll_timeout',
      'taskId=task-1',
      expect.stringMatching(/^observed_at=\d+$/),
      expect.stringMatching(/^deadline_at=\d+$/),
    );
  });

  it('treats empty content and a read that synchronously aborts as completed', async () => {
    const controller = new AbortController();
    const motionFs = {
      existsSync: vi.fn(() => true),
      readSync: vi.fn(() => {
        controller.abort(new Error('abort after read'));
        return '';
      }),
    };
    const audit = makeMockAudit();

    const outcome = await waitForTaskResult(
      fixtureCompletionGate(motionFs as never), 'task-1', 100, 10, audit, false, controller.signal,
    );

    expect(outcome).toEqual({ kind: 'completed', content: '' });
    expect(audit.write).not.toHaveBeenCalledWith(
      MEMORY_AUDIT_EVENTS.RANDOM_DREAM_WAIT_TIMEOUT,
      expect.anything(),
    );
  });

  it('keeps non-ENOENT read failures exceptional', async () => {
    const error = Object.assign(new Error('EACCES: result denied'), { code: 'EACCES' });
    const motionFs = {
      existsSync: vi.fn(() => true),
      readSync: vi.fn(() => { throw error; }),
    };

    await expect(waitForTaskResult(fixtureCompletionGate(motionFs as never), 'task-1', 100)).rejects.toBe(error);
  });
});

describe('runRandomDream completed wait consumption', () => {
  let root: string;
  let motionDir: string;

  beforeEach(async () => {
    root = await createTempDir();
    motionDir = path.join(root, 'motion');
    await fs.mkdir(path.join(motionDir, 'inbox', 'pending'), { recursive: true });
    await fs.mkdir(path.join(root, 'claws', 'claw-1', 'contract', 'archive', 'contract-1'), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(root);
  });

  function fixture(signal?: AbortSignal) {
    const fileSystem = new NodeFileSystem({ baseDir: root });
    const schedule = vi.fn().mockResolvedValue('task-1');
    const notifyMotion = vi.fn().mockResolvedValue(undefined);
    const audit = makeMockAudit();
    const opts: RandomDreamOptions = {
      clawTopology: createClawTopology({ fs: fileSystem, chestnutRoot: root, motionDir }),
      motionDir: motionDir as RandomDreamOptions['motionDir'],
      taskSystem: { schedule } as unknown as RandomDreamOptions['taskSystem'],
      prepareSubagentInput: prepareRandomDreamInputFixture,
      fs: fileSystem,
      motionFs: new NodeFileSystem({ baseDir: motionDir }),
    get completionGate() { return fixtureCompletionGate(this.motionFs); },
      audit,
      notifyMotion,
      signal,
    };
    return { opts, notifyMotion, audit };
  }

  async function writeResult(content: string) {
    const dir = path.join(motionDir, 'tasks', 'queues', 'results', 'task-1');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'result.txt'), 'done');
    await fs.writeFile(path.join(dir, 'daemon.log'), content);
  }

  it('settles empty completed content without a timeout event', async () => {
    await writeResult('');
    const { opts, notifyMotion, audit } = fixture();

    await runRandomDream(opts);

    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle).toEqual([]);
    expect(notifyMotion).not.toHaveBeenCalled();
    expect(vi.mocked(audit.write).mock.calls.filter(call =>
      call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_WAIT_TIMEOUT
      || call[0] === MEMORY_AUDIT_EVENTS.RANDOM_DREAM_SUBAGENT_TIMEOUT
    )).toEqual([]);
  });

  it('finishes output, state, and the current notification after a read-side abort', async () => {
    await writeResult('[DREAM_OUTPUT contract_id="contract-1"]insight[/DREAM_OUTPUT]');
    const controller = new AbortController();
    const { opts, notifyMotion } = fixture(controller.signal);
    const originalRead = opts.motionFs.readSync.bind(opts.motionFs);
    vi.spyOn(opts.motionFs, 'readSync').mockImplementation(file => {
      const content = originalRead(file);
      if (file.endsWith('daemon.log')) controller.abort(new Error('result already read'));
      return content;
    });

    await runRandomDream(opts);

    expect(notifyMotion).toHaveBeenCalledOnce();
    expect(await fs.readFile(path.join(motionDir, 'memory/dream-outputs/task-1.txt'), 'utf8')).toBe('insight');
    const state = JSON.parse(await fs.readFile(path.join(root, '.random-dream-state.json'), 'utf8'));
    expect(state.pendingLateSettle).toEqual([]);
    expect(state.pendingNotifications).toEqual([]);
  });
});
