import { makeTestPreparedSubagentInput } from '../../helpers/agent-access.js';
import { afterEach, describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { type AtomicWriteResult } from '../../../src/foundation/fs/index.js';
import { NoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import {
  createSubagentExecutionStore,
  SubagentExecutionStoreError,
} from '../../../src/core/subagent/execution-store.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

class InjectingFileSystem extends NoFsyncFileSystem {
  constructor(
    baseDir: string,
    private readonly inject: (
      recordPath: string,
      write: () => Promise<AtomicWriteResult>,
    ) => Promise<AtomicWriteResult>,
  ) {
    super({ baseDir });
  }

  override writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    return this.inject(recordPath, () => super.writeAtomic(recordPath, content));
  }
}

describe('Phase 2248 Step C execution store', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) await cleanupTempDir(tempDir);
    tempDir = undefined;
  });

  async function setup(tag: string, fs?: NoFsyncFileSystem) {
    tempDir = await createTrackedTempDir(`chestnut-exec-store-${tag}-`);
    const filesystem = fs ?? new NoFsyncFileSystem({ baseDir: tempDir });
    const resultDir = 'results/run';
    const location = { runId: 'run-a', resultDir };
    const left = createSubagentExecutionStore({ fs: filesystem, resultDir, newAttemptId: () => 'opaque-left' });
    const right = createSubagentExecutionStore({ fs: filesystem, resultDir, newAttemptId: () => 'opaque-right' });
    return { fs: filesystem, location, left, right };
  }

  async function prepareBoth(
    left: ReturnType<typeof createSubagentExecutionStore>,
    right: ReturnType<typeof createSubagentExecutionStore>,
    location: { runId: string; resultDir: string },
  ) {
    const input = { prompt: 'persist me', config: { b: 2, a: 1 } };
    await left.prepareInput(location, input);
    await right.prepareInput(location, { config: { a: 1, b: 2 }, prompt: 'persist me' });
    return (await left.prepareInput(location, input)).document;
  }

  it('publishes one complete claim under concurrent no-replace admission', async () => {
    const { fs, location, left, right } = await setup('claim-race');
    const input = await prepareBoth(left, right, location);

    const results = await Promise.all([
      left.claimAttempt({ location, inputDigest: input.inputDigest, ordinal: 1, parentAttemptId: null, startBasis: 'start' }),
      right.claimAttempt({ location, inputDigest: input.inputDigest, ordinal: 1, parentAttemptId: null, startBasis: 'start' }),
    ]);

    expect(results.filter(result => result.kind === 'claimed')).toHaveLength(1);
    expect(results.filter(result => result.kind === 'existing')).toHaveLength(1);
    const claim = results[0].kind === 'claimed' ? results[0].claim : results[1].kind === 'claimed' ? results[1].claim : undefined;
    expect(claim).toBeDefined();
    const raw = await fs.read(path.join(location.resultDir, 'execution/attempts/1/claim.json'));
    const persisted = JSON.parse(raw);
    expect(persisted).toMatchObject({
      schema_version: 1,
      runId: location.runId,
      ordinal: 1,
      attemptId: claim!.attemptId,
      inputDigest: input.inputDigest,
      owner: { kind: 'captured' },
      startBasis: { kind: 'start' },
    });
    expect(persisted.owner.processRef).toEqual(expect.any(String));
    expect(persisted.owner.evidence).toBeDefined();
    expect(raw).not.toBe('');
  });

  it('re-reads identical input and rejects different input without replacing the original', async () => {
    const { fs, location, left } = await setup('input');
    const original = await left.prepareInput(location, { prompt: 'original', nested: { x: 1 } });
    const before = await fs.read(left.inputPath);

    const same = await left.prepareInput(location, { nested: { x: 1 }, prompt: 'original' });
    expect(same.document.inputDigest).toBe(original.document.inputDigest);
    expect(same.persistence).toBeUndefined();

    await expect(left.prepareInput(location, { prompt: 'different', nested: { x: 1 } }))
      .rejects.toMatchObject({ kind: 'conflict' });
    expect(await fs.read(left.inputPath)).toBe(before);
    expect(JSON.parse(before).input.prompt).toBe('original');
  });

  it('includes inherited binding and parent actor in the immutable digest/conflict', async () => {
    const { fs, location, left } = await setup('binding-digest');
    const original = makeTestPreparedSubagentInput();
    const admitted = await left.prepareInput(location, original);
    const before = await fs.read(left.inputPath);
    const changed = {
      ...makeTestPreparedSubagentInput(),
      parentActorId: 'another-parent',
    };

    await expect(left.prepareInput(location, changed)).rejects.toMatchObject({ kind: 'conflict' });
    expect(await fs.read(left.inputPath)).toBe(before);
    const otherStore = createSubagentExecutionStore({ fs, resultDir: 'results/other' });
    const other = await otherStore.prepareInput({ runId: 'other', resultDir: 'results/other' }, changed);
    expect(admitted.document.inputDigest).not.toBe(other.document.inputDigest);
  });

  it('preserves and reports an empty/corrupt claim instead of taking it over', async () => {
    const { fs, location, left, right } = await setup('corrupt');
    const input = await prepareBoth(left, right, location);
    const claimed = await left.claimAttempt({ location, inputDigest: input.inputDigest, ordinal: 1, parentAttemptId: null, startBasis: 'start' });
    if (claimed.kind !== 'claimed') throw new Error('expected claim winner');
    const claimPath = path.join(location.resultDir, 'execution/attempts/1/claim.json');
    await fs.writeAtomic(claimPath, '');

    const read = await right.read(location.runId);
    expect(read.kind).toBe('corrupt');
    expect(await fs.read(claimPath)).toBe('');
    await expect(right.latestClaim(location.runId)).rejects.toMatchObject({ kind: 'corrupt' });
  });

  it('rebuilds state from a committed event when the snapshot write fails', async () => {
    const holder: { fs?: InjectingFileSystem } = {};
    tempDir = await createTrackedTempDir('chestnut-exec-store-state-failure-');
    const filesystem = new InjectingFileSystem(tempDir, async (recordPath, write) => {
      if (recordPath.endsWith('/state.json')) throw new Error('injected state snapshot failure');
      return write();
    });
    holder.fs = filesystem;
    const store = createSubagentExecutionStore({ fs: filesystem, resultDir: 'results/run' });
    const location = { runId: 'run-a', resultDir: 'results/run' };
    const input = await store.prepareInput(location, { prompt: 'x' });
    const claimed = await store.claimAttempt({ location, inputDigest: input.document.inputDigest, ordinal: 1, parentAttemptId: null, startBasis: 'start' });
    if (claimed.kind !== 'claimed') throw new Error('expected claim');
    await claimed.writer.transition({ state: 'prepared' });

    const transition = await claimed.writer.transition({ state: 'running', reason: { step: 1 } });
    expect(transition.event).toMatchObject({ persisted: true, durable: true });
    expect(transition.state).toMatchObject({ persisted: false, kind: 'failed' });
    expect(transition.state?.error).toContain('injected state snapshot failure');

    const replay = await store.readView(claimed.claim);
    expect(replay).toMatchObject({ sequence: 2, state: 'running', reason: { step: 1 } });
    expect(holder.fs).toBe(filesystem);
  });

  it('keeps committed-but-not-durable outcome evidence explicit', async () => {
    tempDir = await createTrackedTempDir('chestnut-exec-store-durability-');
    const filesystem = new InjectingFileSystem(tempDir, async (recordPath, write) => {
      const result = await write();
      if (recordPath.includes('.outcome.json.staging-')) {
        return { kind: 'committed_platform_limited', error: Object.assign(new Error('directory fsync unsupported'), { code: 'ENOTSUP' }) };
      }
      return result;
    });
    const store = createSubagentExecutionStore({ fs: filesystem, resultDir: 'results/run' });
    const location = { runId: 'run-a', resultDir: 'results/run' };
    const input = await store.prepareInput(location, { prompt: 'x' });
    const claimed = await store.claimAttempt({ location, inputDigest: input.document.inputDigest, ordinal: 1, parentAttemptId: null, startBasis: 'start' });
    if (claimed.kind !== 'claimed') throw new Error('expected claim');
    await claimed.writer.transition({ state: 'prepared' });

    const final = await claimed.writer.settle({ kind: 'completed', content: 'real result', rawResult: { ok: true } });
    expect(final.persistence.outcome).toMatchObject({
      kind: 'committed_platform_limited', persisted: true, durable: false,
    });
    expect(final.persistence.outcome.error).toContain('directory fsync unsupported');
    expect((await store.readView(claimed.claim)).outcome?.content).toBe('real result');
  });

  it('returns recovery_required with original evidence when outcome publication fails', async () => {
    tempDir = await createTrackedTempDir('chestnut-exec-store-outcome-failure-');
    const filesystem = new InjectingFileSystem(tempDir, async (recordPath, write) => {
      if (recordPath.includes('.outcome.json.staging-')) throw new Error('injected read-only outcome directory');
      return write();
    });
    const store = createSubagentExecutionStore({ fs: filesystem, resultDir: 'results/run' });
    const location = { runId: 'run-a', resultDir: 'results/run' };
    const input = await store.prepareInput(location, { prompt: 'x' });
    const claimed = await store.claimAttempt({ location, inputDigest: input.document.inputDigest, ordinal: 1, parentAttemptId: null, startBasis: 'start' });
    if (claimed.kind !== 'claimed') throw new Error('expected claim');
    await claimed.writer.transition({ state: 'prepared' });

    const final = await claimed.writer.settle({ kind: 'completed', content: 'not falsely durable' });
    expect(final.kind).toBe('completed');
    expect(final.persistence.outcome).toMatchObject({ persisted: false, durable: false, kind: 'failed' });
    expect(final.persistence.outcome.error).toContain('injected read-only outcome directory');
    expect(final.degraded).toContainEqual(expect.objectContaining({ stage: 'outcome' }));
    expect(claimed.writer.view.state).toBe('recovery_required');
    const read = await store.readView(claimed.claim);
    expect(read.state).toBe('recovery_required');
    expect(read.outcome).toBeUndefined();
    await expect(store.readView({ ...claimed.claim, attemptId: 'missing' })).rejects.toBeInstanceOf(SubagentExecutionStoreError);
  });
});

/**
 * Phase 2289 Step B09: the store persists the driver-provided public content
 * together with raw evidence. Reopening a new outcome does not change it, and an
 * already committed legacy outcome (empty public content + raw capture) is never
 * rewritten or retried from its private capture.
 */
describe('Phase 2289 Step B execution-store content boundary', () => {
  let tempDir: string | undefined;

  afterEach(async () => {
    if (tempDir) await cleanupTempDir(tempDir);
    tempDir = undefined;
  });

  it('B09: new outcome reads back verbatim and an old captured outcome stays byte-identical', async () => {
    tempDir = await createTrackedTempDir('chestnut-exec-store-phase2289-b09-');
    const fs = new NoFsyncFileSystem({ baseDir: tempDir });
    const location = { runId: 'b09-new', resultDir: 'results/b09-new' };
    const store = createSubagentExecutionStore({ fs, resultDir: location.resultDir });
    const input = await store.prepareInput(location, makeTestPreparedSubagentInput('b09 new'));
    const claimed = await store.claimAttempt({
      location, inputDigest: input.document.inputDigest, ordinal: 1, parentAttemptId: null, startBasis: 'start',
    });
    if (claimed.kind !== 'claimed') throw new Error('expected new claim');
    await claimed.writer.transition({ state: 'prepared' });
    await claimed.writer.transition({ state: 'running' });
    await claimed.writer.settle({
      kind: 'completed',
      content: 'captured public text',
      rawResult: { text: 'original text', capturedResult: { result: 'captured public text' } },
    });

    const read = await store.readView(claimed.claim);
    expect(read.outcome).toMatchObject({
      content: 'captured public text',
      rawResult: { text: 'original text', capturedResult: { result: 'captured public text' } },
    });

    const legacyLocation = { runId: 'b09-legacy', resultDir: 'results/b09-legacy' };
    const legacyStore = createSubagentExecutionStore({ fs, resultDir: legacyLocation.resultDir });
    const legacyInput = await legacyStore.prepareInput(legacyLocation, makeTestPreparedSubagentInput('b09 legacy'));
    const legacyClaim = await legacyStore.claimAttempt({
      location: legacyLocation,
      inputDigest: legacyInput.document.inputDigest,
      ordinal: 1,
      parentAttemptId: null,
      startBasis: 'start',
    });
    if (legacyClaim.kind !== 'claimed') throw new Error('expected legacy claim');
    await legacyClaim.writer.transition({ state: 'prepared' });
    await legacyClaim.writer.transition({ state: 'running' });
    await legacyClaim.writer.settle({
      kind: 'completed',
      content: '',
      rawResult: { text: '', capturedResult: { result: 'old private reason' } },
    });

    const legacyOutcomePath = path.join(legacyLocation.resultDir, 'execution/attempts/1/outcome.json');
    const before = await fs.read(legacyOutcomePath);
    const reopened = await legacyStore.readView(legacyClaim.claim);
    expect(reopened.outcome).toMatchObject({
      content: '',
      rawResult: { text: '', capturedResult: { result: 'old private reason' } },
    });
    expect(await fs.read(legacyOutcomePath)).toBe(before);
    expect((await fs.list(path.join(legacyLocation.resultDir, 'execution/attempts'), { includeDirs: true })).map(entry => entry.name))
      .toEqual(['1']);
  });
});
