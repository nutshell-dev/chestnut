import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  saveRecordStage,
  type OperationRecord,
  type SaveRecord,
} from '../../../../src/foundation/version-store/operation-records.js';
import { operationRef } from '../../../../src/foundation/version-store/operation-journal.js';
import type { VersionId } from '../../../../src/foundation/version-store/index.js';
import {
  createRepositoryFixture,
  treeFact,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';
import { git, gitNoFsync, GIT_ENV } from './helpers/git-trace.js';
import { readOperationFact, replaceOperationFact } from '../operation-test-helper.js';

// T-layer gap registered in G0: tsc has no negative gate for illegal save stages/field
// combinations. These tests exercise the production derivation/parser only; no parallel
// test-only record type or compile-time rejection contract is invented here.

function gitInput(repositoryDir: string, input: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repositoryDir, env: GIT_ENV, encoding: 'utf8', input,
  }).trim();
}

function replaceRecordJson(repositoryDir: string, operationId: string, revision: string, json: string): string {
  const blob = gitInput(repositoryDir, json, 'hash-object', '-w', '--stdin');
  const tree = gitInput(repositoryDir, `100644 blob ${blob}\trecord.json\n`, 'mktree');
  const commit = gitNoFsync(repositoryDir, 'commit-tree', tree, '-m', 'untrusted operation record fixture');
  gitNoFsync(repositoryDir, 'update-ref', operationRef(operationId), commit, revision);
  return commit;
}

function completedPublishRecord(record: OperationRecord): Extract<OperationRecord, { kind: 'publish' }> {
  if (record.kind !== 'publish' || record.data.status !== 'completed') {
    throw new Error('completed publish fixture expected');
  }
  return record;
}

async function withRepository(
  prefix: string,
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe.concurrent('Phase2333 A4 STATE-INTEGRITY', { timeout: VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS }, () => {
  it('uses production saveRecordStage derivation for claimed/captured/candidate/completed', () => {
    const base: SaveRecord = {
      schema: 1, kind: 'save', operationId: 'stage-fixture', workspaceId: 'ws-stage-fixture',
      messageSha256: '0'.repeat(64), status: 'prepared',
    };
    expect(saveRecordStage(base)).toBe('claimed');
    expect(saveRecordStage({ ...base, tree: '1'.repeat(40) })).toBe('captured');
    expect(saveRecordStage({ ...base, tree: '1'.repeat(40), candidate: '2'.repeat(40) }))
      .toBe('candidate');
    expect(saveRecordStage({ ...base, candidate: '2'.repeat(40) })).toBe('candidate');
    expect(saveRecordStage({
      ...base, status: 'completed', version: '3'.repeat(40), noChange: false,
    })).toBe('completed');
    expect(saveRecordStage({ ...base, status: 'claimed' })).toBe('claimed');
    expect(saveRecordStage({ ...base, status: 'captured', tree: '1'.repeat(40) })).toBe('captured');
  });

  it('passes a legal neighboring save and rejects malformed JSON without repairing it', async () => {
    await withRepository('phase2333-state-json-', async fixture => {
      const { store, repositoryDir } = fixture;
      const corrupt = await beginEdit(store, fixture.published, 'state-json-corrupt', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'corrupt me\n' });
      });
      const legal = await beginEdit(store, fixture.published, 'state-json-legal', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'leave me valid\n' });
      });
      expect(corrupt.candidate).not.toBe(legal.candidate);
      const corruptOperation = 'state-json-corrupt-save';
      const legalOperation = 'state-json-legal-save';
      const original = await readOperationFact(repositoryDir, corruptOperation);
      await expect(store.inspectOperation(legalOperation)).resolves.toMatchObject({
        kind: 'save', status: 'completed', version: legal.candidate,
      });

      const revision = replaceRecordJson(repositoryDir, corruptOperation, original.revision, '{broken');
      const before = treeFact(repositoryDir);
      await expect(store.inspectOperation(corruptOperation)).rejects.toMatchObject({ kind: 'record_corrupt' });
      expect(treeFact(repositoryDir)).toBe(before);
      expect(git(repositoryDir, 'rev-parse', operationRef(corruptOperation))).toBe(revision);
      expect(git(repositoryDir, 'cat-file', 'blob', `${revision}:record.json`)).toBe('{broken');
      await expect(store.inspectOperation(legalOperation)).resolves.toMatchObject({
        kind: 'save', status: 'completed', version: legal.candidate,
      });
    });
  });

  it('rejects multiple applied attempts through public parsing and preserves the untrusted record', async () => {
    await withRepository('phase2333-state-applied-', async fixture => {
      const { store, repositoryDir } = fixture;
      const base = fixture.published;
      const { candidate } = await beginEdit(store, base, 'state-multiple-applied', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'first applied\n' });
      });
      const operationId = 'state-multiple-applied-publish';
      const input = {
        operationId, candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'state',
      } as const;
      const result = await store.publish(input);
      expect(result.kind).toBe('published');
      if (result.kind !== 'published') throw new Error('published result expected');
      await expect(store.inspectOperation(operationId)).resolves.toMatchObject({
        kind: 'publish', status: 'completed', result,
      });

      const tree = git(repositoryDir, 'rev-parse', `${result.version}^{tree}`);
      const second = gitNoFsync(repositoryDir, 'commit-tree', tree, '-p', result.version,
        '-m', 'second applied attempt fixture') as VersionId;
      gitNoFsync(repositoryDir, 'update-ref', 'refs/version/published', second);
      const head = await readOperationFact(repositoryDir, operationId);
      const record = completedPublishRecord(head.record);
      const corrupt = await replaceOperationFact(repositoryDir, head, {
        ...record,
        data: {
          ...record.data, status: 'prepared', result: undefined,
          attempts: [{ commit: result.version, base }, { commit: second, base: result.version }],
        },
      });
      const before = treeFact(repositoryDir);
      await expect(store.inspectOperation(operationId)).rejects.toMatchObject({ kind: 'record_corrupt' });
      expect(treeFact(repositoryDir)).toBe(before);
      expect(await readOperationFact(repositoryDir, operationId)).toEqual(corrupt);
      expect(corrupt.record.kind === 'publish' && corrupt.record.data.attempts).toEqual([
        { commit: result.version, base }, { commit: second, base: result.version },
      ]);
    });
  });

  it('rejects a multi-parent recorded attempt without rewriting it or moving published', async () => {
    await withRepository('phase2333-state-parents-', async fixture => {
      const { store, repositoryDir } = fixture;
      const base = fixture.published;
      const { candidate } = await beginEdit(store, base, 'state-multiple-parents', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'parent check\n' });
      });
      const operationId = 'state-multiple-parents-publish';
      const result = await store.publish({
        operationId, candidate, prefix: 'skills/a', expectedPathRevision: null, metadata: 'state',
      });
      expect(result.kind).toBe('published');
      if (result.kind !== 'published') throw new Error('published result expected');
      await expect(store.inspectOperation(operationId)).resolves.toMatchObject({ status: 'completed', result });

      const tree = git(repositoryDir, 'rev-parse', `${base}^{tree}`);
      const otherParent = gitNoFsync(repositoryDir, 'commit-tree', tree, '-p', base, '-m', 'other parent');
      const multiple = gitNoFsync(repositoryDir, 'commit-tree', tree, '-p', base, '-p', otherParent,
        '-m', 'multiple parents');
      const head = await readOperationFact(repositoryDir, operationId);
      const record = completedPublishRecord(head.record);
      const corrupt = await replaceOperationFact(repositoryDir, head, {
        ...record,
        data: {
          ...record.data, status: 'prepared', result: undefined,
          attempts: [{ commit: result.version, base }, { commit: multiple, base }],
        },
      });
      const publishedBefore = await store.readPublished();
      const before = treeFact(repositoryDir);
      const error = await store.inspectOperation(operationId).catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        kind: 'record_corrupt', context: { commit: { kind: 'applied', version: result.version } },
      });
      expect(treeFact(repositoryDir)).toBe(before);
      expect(await store.readPublished()).toBe(publishedBefore);
      expect(await readOperationFact(repositoryDir, operationId)).toEqual(corrupt);
      expect(git(repositoryDir, 'rev-list', '--parents', '-n', '1', multiple).split(/\s+/))
        .toEqual([multiple, base, otherParent]);
    });
  });
});
