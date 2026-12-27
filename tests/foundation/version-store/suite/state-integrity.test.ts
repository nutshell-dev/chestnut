import { describe, expect, it } from 'vitest';
import { candidateSlot } from '../../../../src/foundation/version-store/operation-journal.js';
import {
  assertCandidateRecord,
  assertOperationRecord,
  assertWorkspaceLocatorRecord,
} from '../../../../src/foundation/version-store/operation-records.js';
import { makeOperationEngine, readOperationFact, replaceOperationPayload } from '../operation-test-helper.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { beginEdit, expectBytes, writeFiles } from './helpers/workspace-fixture.js';

async function withRepository(prefix: string, run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VS-STATE-INTEGRITY', () => {
  // @verifies VersionStore-STATE-TYPE-SAFETY
  it('accepts only discriminated prepared/completed records with exact field combinations', () => {
    const base = {
      operationId: 'stage-fixture', workspaceId: 'ws-stage-fixture', message: 'm',
    };
    expect(assertOperationRecord({ kind: 'save', ...base, status: 'prepared' })).toMatchObject({ status: 'prepared' });
    expect(assertOperationRecord({
      kind: 'save', ...base, status: 'completed', version: 'v', tree: 't',
    })).toMatchObject({ status: 'completed', version: 'v' });
    expect(() => assertOperationRecord({ kind: 'save', ...base, status: 'completed' }))
      .toThrowError('completed save is invalid');
    expect(() => assertOperationRecord({ kind: 'save', ...base, status: 'prepared', version: 'v' }))
      .toThrowError('prepared save has terminal or unknown fields');
    expect(() => assertOperationRecord({
      kind: 'publish', operationId: 'p', candidate: 'c', expected: 'e', metadata: 'm', status: 'completed',
    })).toThrowError('completed publish has no result');
    expect(assertCandidateRecord({
      kind: 'candidate', candidateId: 'c', base: 'b', tree: 't', operationId: 'o', workspaceId: 'w',
    })).toMatchObject({ candidateId: 'c' });
    expect(assertWorkspaceLocatorRecord({ kind: 'workspace_locator', workspaceId: 'w', operationId: 'o' }))
      .toMatchObject({ workspaceId: 'w' });
  });

  // @verifies VersionStore-STATE-TYPE-SAFETY
  it('passes a legal neighboring save and rejects malformed JSON without repairing it', async () => {
    await withRepository('phase2399-state-json-', async fixture => {
      const corrupt = await beginEdit(fixture.store, fixture.published, 'state-json-corrupt', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'corrupt me\n' });
      });
      const legal = await beginEdit(fixture.store, fixture.published, 'state-json-legal', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'leave me valid\n' });
      });
      const operationId = 'state-json-corrupt-save';
      const original = await readOperationFact(fixture, operationId);
      const payload = new TextEncoder().encode('{broken');
      await replaceOperationPayload(fixture, operationId, original.revision, payload);
      const engine = await makeOperationEngine(fixture);
      await expect(fixture.store.inspectOperation(operationId)).rejects.toMatchObject({ kind: 'record_corrupt' });
      expect(Array.from((await engine.readSlot(`op:${operationId}`))!.payload)).toEqual(Array.from(payload));
      await expect(fixture.store.inspectOperation('state-json-legal-save')).resolves.toMatchObject({
        kind: 'save', status: 'completed', version: legal.candidate,
      });
      expectBytes(await fixture.store.readFiles(legal.candidate, ['skills/a/SKILL.md']), {
        'skills/a/SKILL.md': 'leave me valid\n',
      });
      expect(corrupt.candidate).not.toBe(legal.candidate);
    });
  });

  // @verifies VersionStore-STATE-TYPE-SAFETY
  it('rejects a completed publish without its result and preserves the untrusted payload', async () => {
    await withRepository('phase2399-state-publish-', async fixture => {
      const { candidate } = await beginEdit(fixture.store, fixture.published, 'state-missing-result', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'content\n' });
      });
      const operationId = 'state-missing-result-publish';
      await fixture.store.publish({ operationId, candidate, expected: fixture.published, metadata: 'state' });
      const head = await readOperationFact(fixture, operationId);
      const payload = new TextEncoder().encode(JSON.stringify({
        kind: 'publish', operationId, candidate, expected: fixture.published, metadata: 'state', status: 'completed',
      }));
      await replaceOperationPayload(fixture, operationId, head.revision, payload);
      await expect(fixture.store.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'record_corrupt', context: { operationId },
      });
      const engine = await makeOperationEngine(fixture);
      expect(Array.from((await engine.readSlot(`op:${operationId}`))!.payload)).toEqual(Array.from(payload));
      expect(await fixture.store.readPublished()).not.toBe(fixture.published);
    });
  });

  // @verifies VersionStore-STATE-TYPE-SAFETY
  it('rejects a mismatched candidate base without rewriting it or moving published', async () => {
    await withRepository('phase2399-state-binding-', async fixture => {
      const { candidate } = await beginEdit(fixture.store, fixture.published, 'state-wrong-binding', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'binding\n' });
      });
      const engine = await makeOperationEngine(fixture);
      const slot = await engine.readSlot(candidateSlot(candidate));
      if (slot === null) throw new Error('candidate slot required');
      const record = JSON.parse(new TextDecoder().decode(slot.payload)) as Record<string, unknown>;
      const payload = new TextEncoder().encode(JSON.stringify({ ...record, base: 'wrong-base' }));
      const written = await engine.compareAndSwapSlot({
        slot: candidateSlot(candidate), expectedRevision: slot.revision, nextPayload: payload,
      });
      expect(written.kind).toBe('applied');
      await expect(fixture.store.publish({
        operationId: 'state-wrong-binding-publish', candidate, expected: fixture.published, metadata: 'state',
      })).rejects.toMatchObject({ kind: 'invalid_input' });
      expect(await fixture.store.readPublished()).toBe(fixture.published);
      expect(Array.from((await engine.readSlot(candidateSlot(candidate)))!.payload)).toEqual(Array.from(payload));
    });
  });
});
