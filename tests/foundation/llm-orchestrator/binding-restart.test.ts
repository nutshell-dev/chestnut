import { afterEach, describe, expect, it } from 'vitest';
import * as fsNative from 'node:fs';
import * as path from 'node:path';
import type { llmProviderCall } from '../../../src/foundation/llm-provider/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { LLMOrchestratorImpl } from '../../../src/foundation/llm-orchestrator/orchestrator.js';
import { LLM_INSTANCE_STATE_FILE, type LLMInstanceStateV5 } from '../../../src/foundation/llm-orchestrator/instance-state.js';
import type { BoundInvocation } from '../../../src/foundation/llm-orchestrator/configuration-view.js';
import type { LLMOrchestratorConfig } from '../../../src/foundation/llm-orchestrator/types.js';
import {
  connection,
  durableProviderCandidate,
  legacyProviderFactory,
} from './provider-test-fixtures.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { internalsOf } from './test-internals.js';

type LLMProvider = llmProviderCall.LLMProvider;
type LLMResponse = llmProviderCall.LLMResponse;
const OK: LLMResponse = { content: [], stop_reason: 'end_turn' };
const dirs: string[] = [];
const owners: LLMOrchestratorImpl[] = [];

afterEach(async () => {
  for (const owner of owners.splice(0)) await owner.close();
  for (const dir of dirs.splice(0)) await cleanupTempDir(dir);
});

function config(name: string, fs: NodeFileSystem): LLMOrchestratorConfig {
  const adapter: LLMProvider = { name, model: `model-${name}`, call: async () => OK };
  return {
    primary: durableProviderCandidate(connection(name, { model: `model-${name}`, baseUrl: `https://${name}.test` })),
    maxAttempts: 2,
    retryDelayMs: 5,
    events: { emit: () => {} },
    providerFactory: legacyProviderFactory(() => adapter),
    lifecycle: { mode: 'durable', fs },
  };
}

async function admitted(owner: LLMOrchestratorImpl, requestKey: string): Promise<BoundInvocation> {
  const result = await internalsOf(owner).recoveryController.beginBound({
    requestKey,
    facts: { interventionIds: [] },
    options: { messages: [{ role: 'user', content: requestKey }] },
  });
  if (result.kind !== 'admitted') throw new Error('expected admission');
  return result.bound;
}

async function fixture() {
  const dir = await createTrackedTempDir('binding-restart-');
  dirs.push(dir);
  const fs = new NodeFileSystem({ baseDir: dir });
  const statePath = path.join(dir, 'status', LLM_INSTANCE_STATE_FILE);
  const makeOwner = (name = 'alpha') => {
    const owner = new LLMOrchestratorImpl({ ...config(name, fs), lifecycle: { mode: 'durable', fs } });
    owners.push(owner);
    return owner;
  };
  const read = () => JSON.parse(fsNative.readFileSync(statePath, 'utf8')) as LLMInstanceStateV5;
  return { makeOwner, read, statePath };
}

describe('Step D restart binding lifecycle', () => {
  it('rebuilds a matching unstarted binding and finish retains its terminal history', async () => {
    const f = await fixture();
    let owner = f.makeOwner();
    const first = await admitted(owner, 'resume-request');
    await owner.close();
    owner = f.makeOwner();

    const restarted = await admitted(owner, 'resume-request');
    expect(restarted.invocationId).toBe(first.invocationId);
    expect(restarted.attemptId).toBe(first.attemptId);
    expect(restarted.view.viewId).toBe(first.view.viewId);
    expect(restarted.view.viewId).not.toBe(internalsOf(owner).recoveryController.currentView().viewId);

    await internalsOf(owner).recoveryController.finish(restarted.invocationId, restarted.attemptId, 'completed');
    const saved = f.read();
    expect(saved.recovery.invocations).toEqual([]);
    expect(saved.configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId))
      .toMatchObject({
        binding: { kind: 'bound', viewId: first.view.viewId },
        terminal: { outcome: 'completed' },
      });
    expect(saved.configurationEvidence.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ invocationId: first.invocationId, kind: 'finished' }),
    ]));
    expect(saved.configurationEvidence.views.length).toBeGreaterThanOrEqual(2);
  });

  it('marks started work unknown and links the next business admission with predecessor', async () => {
    const f = await fixture();
    let owner = f.makeOwner();
    const first = await admitted(owner, 'unknown-request');
    internalsOf(owner).recoveryController.noteAttemptStarted(first);
    await owner.close();
    owner = f.makeOwner();

    const old = f.read().configurationEvidence.invocations.find(entry => entry.invocationId === first.invocationId)!;
    expect(old.terminal).toMatchObject({ outcome: 'unknown' });
    expect(f.read().recovery.invocations).toEqual([]);

    const next = await admitted(owner, 'unknown-request');
    expect(next.invocationId).not.toBe(first.invocationId);
    expect(next.attemptId).not.toBe(first.attemptId);
    expect(next.view.viewId).toBe(internalsOf(owner).recoveryController.currentView().viewId);
    const record = f.read().configurationEvidence.invocations.find(entry => entry.invocationId === next.invocationId)!;
    expect(record.predecessor).toEqual({
      invocationId: first.invocationId,
      attemptId: first.attemptId,
      reason: 'prior_started_unknown',
    });
  });

  it('marks unavailable and legacy bindings replaced without reusing their attempts', async () => {
    const f = await fixture();
    let owner = f.makeOwner();
    const changed = await admitted(owner, 'replace-request');
    await owner.close();
    owner = f.makeOwner('beta');

    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === changed.invocationId)?.terminal)
      .toMatchObject({ outcome: 'replaced' });
    const replacement = await admitted(owner, 'replace-request');
    expect(replacement.attemptId).not.toBe(changed.attemptId);
    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === replacement.invocationId)?.predecessor)
      .toEqual({
        invocationId: changed.invocationId,
        attemptId: changed.attemptId,
        reason: 'configuration_unavailable',
      });

    const raw = JSON.parse(fsNative.readFileSync(f.statePath, 'utf8')) as LLMInstanceStateV5;
    const legacy = raw.configurationEvidence.invocations.find(entry => entry.invocationId === replacement.invocationId)!;
    legacy.binding = { kind: 'legacy_unknown', reason: 'binding_not_recorded' };
    fsNative.writeFileSync(f.statePath, JSON.stringify(raw));
    await owner.close();
    owner = f.makeOwner('beta');

    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === replacement.invocationId)?.terminal)
      .toMatchObject({ outcome: 'replaced' });
    const afterLegacy = await admitted(owner, 'replace-request');
    expect(afterLegacy.attemptId).not.toBe(replacement.attemptId);
    expect(f.read().configurationEvidence.invocations.find(entry => entry.invocationId === afterLegacy.invocationId)?.predecessor)
      .toEqual({
        invocationId: replacement.invocationId,
        attemptId: replacement.attemptId,
        reason: 'legacy_binding_missing',
      });
  });
});
