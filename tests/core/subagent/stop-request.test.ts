import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { NodeFileSystem, type AtomicWriteResult } from '../../../src/foundation/fs/index.js';
import { createSubagentRunner } from '../../../src/core/subagent/execution-reference.js';
import {
  prepareSubagentInput,
  prepareLegacySubagentInput,
} from '../../../src/core/subagent/index.js';
import { createCanonicalToolManifestFromDefinitions, type AgentAccessBinding } from '../../../src/foundation/tools/index.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { testProcessCapability } from '../../helpers/test-process-capability.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

type ReceiptMode = 'durable' | 'limited' | 'unknown' | 'undefined' | 'throw' | 'sync';

class ReceiptFileSystem extends NodeFileSystem {
  mode: ReceiptMode;

  constructor(baseDir: string, mode: ReceiptMode) {
    super({ baseDir });
    this.mode = mode;
  }

  override async writeAtomic(recordPath: string, content: string): Promise<AtomicWriteResult> {
    if (path.posix.basename(path.posix.dirname(recordPath)) === 'stop-requests'
        && path.posix.basename(recordPath).startsWith('.')) {
      if (this.mode === 'throw') throw new Error('injected stop request staging throw');
      if (this.mode === 'undefined') return undefined as unknown as AtomicWriteResult;
      const receipt = await super.writeAtomic(recordPath, content);
      if (this.mode === 'limited') {
        return { kind: 'committed_platform_limited', error: Object.assign(new Error('limited'), { code: 'EPERM' }) };
      }
      if (this.mode === 'unknown') {
        return { kind: 'committed_durability_unknown', error: Object.assign(new Error('unknown'), { code: 'EIO' }) };
      }
      return receipt;
    }
    return super.writeAtomic(recordPath, content);
  }

  override syncSync(recordPath: string): void {
    if (this.mode === 'sync' && recordPath.includes('/stop-requests')) {
      throw new Error('injected stop request sync failure');
    }
    if (this.mode === 'sync' && recordPath.endsWith('outcome.json')) {
      throw new Error('injected outcome sync failure');
    }
    super.syncSync(recordPath);
  }
}

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await cleanupTempDir(roots.pop()!);
});

async function setup(tag: string, mode: ReceiptMode = 'durable') {
  const root = await createTrackedTempDir(`chestnut-stop-request-${tag}-`);
  roots.push(root);
  const fs = new ReceiptFileSystem(root, mode);
  return { root, fs, resultDir: 'results/run', runId: `run-${tag}` };
}

const STOP_REQUEST_TASK_TIMEOUT_MS = 30_000; // Fixture task budget; assertions do not depend on elapsed wait time.

function prepared(access: AgentAccessBinding) {
  return prepareSubagentInput({
    inheritedAccess: access,
    parentActorId: 'test-parent',
    prompt: 'stop request fixture',
    tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
    budget: { timeoutMs: STOP_REQUEST_TASK_TIMEOUT_MS },
  });
}

async function claim(
  fs: NodeFileSystem,
  resultDir: string,
  runId: string,
  access: AgentAccessBinding,
) {
  const runner = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
  const ref = await runner.start({ runId, resultDir, input: prepared(access) });
  return { runner, ref };
}

function requestFor(ref: { identity: { runId: string; resultDir: string; attemptId: string } }, reason: unknown, requestId = randomUUID()) {
  return { identity: ref.identity, requestId, reason: reason as never };
}

const past = new Date('2001-01-01T00:00:00Z');

async function pin(fs: NodeFileSystem, p: string) {
  await fs.utimes(p, past, past);
  expect((await fs.stat(p)).mtime.getTime()).toBe(past.getTime());
}

async function snapshot(fs: NodeFileSystem, dir: string) {
  const entries = await fs.list(dir, { recursive: true, includeDirs: true });
  entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return {
    root: (await fs.stat(dir)).mtime.getTime(),
    items: await Promise.all(entries.map(async entry => ({
      path: entry.path,
      directory: entry.isDirectory,
      size: entry.size,
      time: entry.mtime.getTime(),
      body: entry.isFile ? await fs.read(entry.path) : null,
    }))),
  };
}

describe('Phase 2302 Step B persistent stop request', () => {
  it('P01: the fixed capability allows the same access and blocks every mismatch with zero request files', async () => {
    const { fs, resultDir, runId } = await setup('p01');
    const access = makeTestAgentAccess();
    const { runner, ref } = await claim(fs, resultDir, runId, access);
    const allowed = await runner.requestStop(requestFor(ref, { type: 'caller_requested' }));
    expect(allowed.kind).toBe('requested');
    expect(await fs.exists(path.join(resultDir, 'execution/attempts/1/stop-requests'))).toBe(true);

    for (const [tag, fixed] of [
      ['subject', makeTestAgentAccess({ subject: 'another-claw' })],
      ['scope', makeTestAgentAccess({ scope: 'c'.repeat(64) })],
      ['policy', makeTestAgentAccess({ policyRevision: 'd'.repeat(64) })],
    ] as const) {
      const local = await setup(`p01-${tag}`);
      const started = await createSubagentRunner({ fs: local.fs, boundAccess: fixed, process: testProcessCapability() })
        .start({ runId: local.runId, resultDir: local.resultDir, input: prepared(access) });
      const observation = await createSubagentRunner({ fs: local.fs, boundAccess: fixed, process: testProcessCapability() }).requestStop({
        identity: started.identity, requestId: randomUUID(), reason: { type: 'caller_requested' },
      });
      expect(observation.kind, tag).toBe('blocked');
      expect(await local.fs.exists(path.join(local.resultDir, 'execution/attempts/1/stop-requests')), tag).toBe(false);
    }

    const noCapability = await setup('p01-no-cap');
    const noCap = await createSubagentRunner({ fs: noCapability.fs, process: testProcessCapability() }).start({
      runId: noCapability.runId, resultDir: noCapability.resultDir, input: prepared(access),
    });
    const noCapObservation = await createSubagentRunner({ fs: noCapability.fs, process: testProcessCapability() }).requestStop({
      identity: noCap.identity, requestId: randomUUID(), reason: { type: 'caller_requested' },
    });
    expect(noCapObservation).toMatchObject({ kind: 'blocked', reason: 'fixed_capability_unavailable' });
    expect(await noCapability.fs.exists(path.join(noCapability.resultDir, 'execution/attempts/1/stop-requests'))).toBe(false);
  });

  it('P02: binds the exact attempt; superseded attempts are blocked and no successor is created', async () => {
    const { fs, resultDir, runId } = await setup('p02');
    const access = makeTestAgentAccess();
    const { runner, ref } = await claim(fs, resultDir, runId, access);
    const successorRunner = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability('gone') });
    const successor = await successorRunner.resume({
      runId, resultDir, input: prepared(access), previousAttemptId: ref.identity.attemptId,
    });
    const observation = await runner.requestStop(requestFor(ref, { type: 'caller_requested' }));
    expect(observation.kind).toBe('blocked');
    expect(observation.kind === 'blocked' ? observation.reason : undefined).toBe('attempt_superseded');
    expect(await fs.exists(path.join(resultDir, 'execution/attempts/1/stop-requests'))).toBe(false);
    expect(await fs.exists(path.join(resultDir, 'execution/attempts/3/claim.json'))).toBe(false);

    const applied = await successorRunner.requestStop(requestFor(successor, { type: 'caller_requested' }));
    expect(applied.kind).toBe('requested');
    expect(await fs.exists(path.join(resultDir, 'execution/attempts/2/stop-requests'))).toBe(true);
    expect(await fs.exists(path.join(resultDir, 'execution/attempts/3/claim.json'))).toBe(false);
  });

  it('P03: the same requestId and reason are idempotent byte-for-byte; a conflict keeps both', async () => {
    const { fs, resultDir, runId } = await setup('p03');
    const access = makeTestAgentAccess();
    const { runner, ref } = await claim(fs, resultDir, runId, access);
    const requestId = randomUUID();
    const first = await runner.requestStop(requestFor(ref, { b: 2, a: 1 }, requestId));
    expect(first.kind).toBe('requested');
    const requestPath = path.join(resultDir, 'execution/attempts/1/stop-requests', `${requestId}.json`);
    const original = await fs.read(requestPath);
    await pin(fs, requestPath);
    const before = await fs.stat(requestPath);

    const second = await runner.requestStop(requestFor(ref, { a: 1, b: 2 }, requestId));
    expect(second.kind).toBe('requested');
    expect(await fs.read(requestPath)).toBe(original);
    expect((await fs.stat(requestPath)).mtime.getTime()).toBe(before.mtime.getTime());

    const conflict = await runner.requestStop(requestFor(ref, { a: 999 }, requestId));
    expect(conflict.kind).toBe('blocked');
    expect(await fs.read(requestPath)).toBe(original);
    expect((await fs.stat(requestPath)).mtime.getTime()).toBe(before.mtime.getTime());
    const conflicts = await fs.list(path.join(resultDir, 'execution/attempts/1/stop-request-conflicts'));
    expect(conflicts.filter(entry => entry.isFile)).toHaveLength(1);
    const candidate = JSON.parse(await fs.read(conflicts.find(entry => entry.isFile)!.path));
    expect(candidate.reason).toEqual({ a: 999 });
  });

  it('P04: non-durable receipts and sync failures are unknown, never requested', async () => {
    for (const mode of ['limited', 'unknown', 'undefined', 'throw', 'sync'] as const) {
      const { fs, resultDir, runId } = await setup(`p04-${mode}`, mode);
      const access = makeTestAgentAccess();
      const { runner, ref } = await claim(fs, resultDir, runId, access);
      const requestId = randomUUID();
      const observation = await runner.requestStop(requestFor(ref, { type: 'caller_requested' }, requestId));
      expect(observation.kind, mode).toBe('unknown');
      const requestPath = path.join(resultDir, 'execution/attempts/1/stop-requests', `${requestId}.json`);
      if (mode === 'sync') {
        // Published before the failed confirmation: visible but explicitly not durable.
        expect(await fs.exists(requestPath)).toBe(true);
        expect(observation.kind === 'unknown' ? observation.evidence : undefined).toMatchObject({
          reason: 'confirm_failed',
        });
      } else {
        expect(await fs.exists(requestPath), mode).toBe(false);
      }

      // The next identical request reuses the same id and only becomes requested
      // after a durable confirmation.
      fs.mode = 'durable';
      const retried = await runner.requestStop(requestFor(ref, { type: 'caller_requested' }, requestId));
      expect(retried.kind, mode).toBe('requested');
      expect(await fs.exists(requestPath), mode).toBe(true);
    }
  });

  it('P05: bad JSON/EIO/ENOENT stay distinct and queryStop performs zero writes', async () => {
    const { fs, resultDir, runId } = await setup('p05');
    const access = makeTestAgentAccess();
    const { runner, ref } = await claim(fs, resultDir, runId, access);
    const requestId = randomUUID();

    await pin(fs, resultDir);
    const entries = await fs.list(resultDir, { recursive: true, includeDirs: true });
    expect(entries.some(entry => entry.isFile)).toBe(true);
    for (const entry of entries) await pin(fs, entry.path);
    const before = await snapshot(fs, resultDir);
    for (const attempt of [1, 2]) {
      const value = await runner.queryStop({ identity: ref.identity, requestId });
      expect(value, String(attempt)).toMatchObject({ kind: 'not_found', requestId });
      expect(await snapshot(fs, resultDir)).toEqual(before);
    }

    const requestPath = path.join(resultDir, 'execution/attempts/1/stop-requests', `${requestId}.json`);
    await fs.ensureDir(path.dirname(requestPath));
    await fs.writeAtomic(requestPath, '{not-json');
    expect(await runner.queryStop({ identity: ref.identity, requestId }))
      .toMatchObject({ kind: 'unknown', requestId });
    expect(await runner.requestStop(requestFor(ref, { type: 'caller_requested' }, requestId)))
      .toMatchObject({ kind: 'unknown', requestId });
    expect(await fs.read(requestPath)).toBe('{not-json');

    const eio = await setup('p05-eio');
    const eioAccess = makeTestAgentAccess();
    const eioClaim = await claim(eio.fs, eio.resultDir, eio.runId, eioAccess);
    const eioId = randomUUID();
    const read = eio.fs.read.bind(eio.fs);
    eio.fs.read = async file => {
      if (file.endsWith(`${eioId}.json`)) throw Object.assign(new Error('controlled read EIO'), { code: 'EIO' });
      return read(file);
    };
    const eioObservation = await eioClaim.runner.queryStop({ identity: eioClaim.ref.identity, requestId: eioId });
    expect(eioObservation.kind).toBe('unknown');
    expect(eioObservation.kind === 'unknown' ? eioObservation.reason : '').toContain('controlled read EIO');
  });

  it('P06: a settled outcome is only confirmed, never rewritten; confirm failure is unknown', async () => {
    const { fs, resultDir, runId } = await setup('p06');
    const access = makeTestAgentAccess();
    const { runner, ref } = await claim(fs, resultDir, runId, access);
    await ref.settle({ kind: 'completed', content: 'original-owner-result' });
    const outcomePath = path.join(resultDir, 'execution/attempts/1/outcome.json');
    const original = await fs.read(outcomePath);
    await pin(fs, outcomePath);
    const before = await fs.stat(outcomePath);

    const requestId = randomUUID();
    const settled = await runner.requestStop(requestFor(ref, { type: 'caller_requested' }, requestId));
    expect(settled.kind).toBe('settled');
    expect(settled.kind === 'settled' ? settled.outcome.content : undefined).toBe('original-owner-result');
    expect(await fs.read(outcomePath)).toBe(original);
    expect((await fs.stat(outcomePath)).mtime.getTime()).toBe(before.mtime.getTime());
    expect(await fs.exists(path.join(resultDir, 'execution/attempts/1/stop-requests'))).toBe(false);

    const queried = await runner.queryStop({ identity: ref.identity, requestId });
    expect(queried.kind).toBe('settled');
    expect(queried.kind === 'settled' ? { durable: queried.durability.durable } : {}).toEqual({ durable: false });
    expect(await fs.read(outcomePath)).toBe(original);
    expect((await fs.stat(outcomePath)).mtime.getTime()).toBe(before.mtime.getTime());

    const failing = await setup('p06-fail', 'sync');
    const failingAccess = makeTestAgentAccess();
    const failedClaim = await claim(failing.fs, failing.resultDir, failing.runId, failingAccess);
    await failedClaim.ref.settle({ kind: 'completed', content: 'must-not-become-durable' });
    const failed = await failedClaim.runner.requestStop(requestFor(failedClaim.ref, { type: 'caller_requested' }, randomUUID()));
    expect(failed.kind).toBe('unknown');
    expect(failed.kind === 'unknown' ? failed.reason : '').toContain('could not be confirmed durable');
  });

  it('P01 missing legacy binding is blocked without writing a request', async () => {
    const { fs, resultDir, runId } = await setup('p01-legacy');
    const access = makeTestAgentAccess();
    const legacy = prepareLegacySubagentInput({
      prompt: 'legacy',
      tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
      budget: { timeoutMs: STOP_REQUEST_TASK_TIMEOUT_MS },
    });
    const runner = createSubagentRunner({ fs, boundAccess: access, process: testProcessCapability() });
    const ref = await runner.start({ runId, resultDir, input: legacy });
    const observation = await runner.requestStop(requestFor(ref, { type: 'caller_requested' }));
    expect(observation.kind).toBe('blocked');
    expect(observation.kind === 'blocked' ? observation.reason : undefined).toBe('missing_binding');
    expect(await fs.exists(path.join(resultDir, 'execution/attempts/1/stop-requests'))).toBe(false);
  });

  it('R4-05: accepted=false acknowledgement is unknown, never applied or completed', async () => {
    const { fs, resultDir, runId } = await setup('r4-05');
    const access = makeTestAgentAccess();
    const { runner, ref } = await claim(fs, resultDir, runId, access);
    const requestId = randomUUID();
    const requested = await runner.requestStop(requestFor(ref, { type: 'caller_requested' }, requestId));
    expect(requested.kind).toBe('requested');
    const requestPath = path.join(resultDir, 'execution/attempts/1/stop-requests', `${requestId}.json`);
    const request = JSON.parse(await fs.read(requestPath)) as { requestDigest: string };
    const ackPath = path.join(resultDir, 'execution/attempts/1/stop-acknowledgements', `${requestId}.json`);
    await fs.ensureDir(path.dirname(ackPath));
    await fs.writeAtomic(ackPath, JSON.stringify({
      schema_version: 1, kind: 'subagent_stop_acknowledgement',
      runId: ref.identity.runId, resultDir: ref.identity.resultDir,
      attemptId: ref.identity.attemptId, ordinal: 1, requestId,
      requestDigest: request.requestDigest,
      receipt: { accepted: false, state: 'settled', persisted: true, durable: true },
      acknowledgedAtMs: Date.now(),
    }));
    const observed = await runner.queryStop({ identity: ref.identity, requestId });
    expect(observed.kind).toBe('unknown');
    expect(observed.kind === 'unknown' ? observed.reason : '').toBe('acknowledgement_accepted_false');
    expect((await ref.read()).outcome).toBeUndefined();
  });
});
