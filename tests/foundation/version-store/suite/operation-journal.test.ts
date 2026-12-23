import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { OperationRecord } from '../../../../src/foundation/version-store/operation-records.js';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import { VersionStoreError, type PublishInput, type VersionId } from '../../../../src/foundation/version-store/index.js';
import {
  createRepositoryFixture,
  publishedRef,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';
import { git } from './helpers/git-trace.js';
import {
  decodeRefCommands,
  makeOperationJournal,
  readOperationFact,
} from '../operation-test-helper.js';

const REAL_EXEC = realExec;

function injectCompletedReceiptFault(repositoryDir: string, operationId: string, cause: Error): {
  execute: typeof realExec;
  faultHit: () => boolean;
} {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    const stdin = (options as { stdin?: string } | undefined)?.stdin;
    if (file === 'git' && hits === 0 && isCompletedRecordUpdate(repositoryDir, operationId, args, stdin)) {
      hits++;
      throw cause;
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, faultHit: () => hits === 1 };
}

function publishInput(operationId: string, candidate: VersionId): PublishInput {
  return {
    operationId,
    candidate,
    prefix: 'skills/a',
    expectedPathRevision: null,
    metadata: `metadata:${operationId}`,
  };
}

function isCompletedRecordUpdate(
  repositoryDir: string,
  operationId: string,
  args: readonly string[],
  stdin?: string,
): boolean {
  const update = decodeRefCommands(args, stdin).find(command =>
    command.kind === 'update' && command.ref.startsWith('refs/version/operations/') &&
    command.next !== undefined);
  if (update?.next === undefined) return false;
  const gitDirIndex = args.indexOf('--git-dir');
  if (gitDirIndex < 0) return false;
  const raw = git(repositoryDir, '--git-dir', args[gitDirIndex + 1], 'cat-file', 'blob',
    `${update.next}:record.json`);
  const record = JSON.parse(raw) as OperationRecord;
  return record.kind === 'publish' && record.operationId === operationId &&
    record.data.status === 'completed';
}

function advancePublishedMany(repositoryDir: string, count: number, labelPrefix: string): void {
  const head = publishedRef(repositoryDir);
  const lines: string[] = [];
  for (let index = 0; index < count; index++) {
    const msg = `${labelPrefix} ${index}`;
    lines.push(
      'commit refs/version/published',
      `mark :${index + 1}`,
      `committer Chestnut <chestnut@local> ${1_700_000_000 + index} +0000`,
      `data ${Buffer.byteLength(msg)}`,
      msg,
      `from ${index === 0 ? head : `:${index}`}`,
    );
  }
  execFileSync('git', ['-c', 'core.fsync=none', 'fast-import', '--quiet'], {
    cwd: repositoryDir,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C' },
    input: `${lines.join('\n')}\n`,
  });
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

describe.concurrent('Phase2333 A4 OPERATION-JOURNAL', { timeout: VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS }, () => {
  it('persists the exact publish input, real attempts and selected result with public traceability', async () => {
    await withRepository('phase2333-journal-facts-', async fixture => {
      const { store, repositoryDir } = fixture;
      const base = fixture.published;
      const { candidate } = await beginEdit(store, base, 'journal-facts', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'journal facts\n' });
      });
      const input = publishInput('journal-facts-publish', candidate);
      const result = await store.publish(input);
      expect(result.kind).toBe('published');
      if (result.kind !== 'published') throw new Error('published result expected');

      const head = await readOperationFact(repositoryDir, input.operationId);
      expect(head.record).toMatchObject({
        schema: 2,
        kind: 'publish',
        operationId: input.operationId,
        input: {
          ...input,
          metadataSha256: createHash('sha256').update(input.metadata).digest('hex'),
        },
        data: {
          status: 'completed',
          candidate,
          prefix: input.prefix,
          expectedPathRevision: null,
          metadata: input.metadata,
          attempts: [{ commit: result.version, base }],
          result,
        },
      });
      expect(git(repositoryDir, 'rev-list', '--parents', '-n', '1', result.version).split(/\s+/))
        .toEqual([result.version, base]);
      expect(git(repositoryDir, 'show', `${result.version}:skills/a/SKILL.md`)).toBe('journal facts');
      await expect(store.inspectOperation(input.operationId)).resolves.toEqual({
        kind: 'publish', operationId: input.operationId, status: 'completed', result,
        metadata: input.metadata,
      });
      expect((await store.history(input.prefix)).some(entry =>
        entry.version === result.version && entry.operationId === input.operationId)).toBe(true);
    });
  });

  it('reconciles a lost completed receipt beyond 32 commits without changing version or metadata', async () => {
    await withRepository('phase2333-journal-deep-', async fixture => {
      const { store, repositoryDir } = fixture;
      const base = fixture.published;
      const { candidate } = await beginEdit(store, base, 'journal-deep', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'deep recovery\n' });
      });
      const operationId = 'journal-deep-publish';
      const input = publishInput(operationId, candidate);
      const cause = new Error('injected completed publish receipt loss');
      const fault = injectCompletedReceiptFault(repositoryDir, operationId, cause);
      const publisher = await fixture.reopen({ exec: fault.execute });
      const error = await publisher.publish(input).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure', cause,
        context: { stage: 'publish_receipt', operationId },
      });
      expect(fault.faultHit(), 'the real completed-record CAS must be reached').toBe(true);

      const applied = publishedRef(repositoryDir) as VersionId;
      expect(applied).not.toBe(base);
      const stalled = await readOperationFact(repositoryDir, operationId);
      expect(stalled.record.kind === 'publish' && stalled.record.data).toMatchObject({
        status: 'prepared', attempts: [{ commit: applied, base }], metadata: input.metadata,
      });
      advancePublishedMany(repositoryDir, 35, 'padding');
      expect(Number(git(repositoryDir, 'rev-list', '--count',
        `${applied}..refs/version/published`))).toBeGreaterThan(32);

      await expect(store.inspectOperation(operationId)).resolves.toEqual({
        kind: 'publish', operationId, status: 'completed',
        result: { kind: 'published', version: applied }, metadata: input.metadata,
      });
      expect((await readOperationFact(repositoryDir, operationId)).revision).toBe(stalled.revision);
      await expect(publisher.publish(input)).resolves.toEqual({ kind: 'published', version: applied });
      const recovered = await readOperationFact(repositoryDir, operationId);
      expect(recovered.record).toMatchObject({
        input: { ...input, metadata: input.metadata },
        data: {
          status: 'completed', metadata: input.metadata,
          attempts: [{ commit: applied, base }], result: { kind: 'published', version: applied },
        },
      });
      expect(publishedRef(repositoryDir)).not.toBe(applied);
    });
  });

  it('does not let a stale prepared revision overwrite the selected completed record', async () => {
    await withRepository('phase2333-journal-stale-', async fixture => {
      const { store, repositoryDir } = fixture;
      const workspace = await store.begin({ operationId: 'journal-stale-begin', base: fixture.published });
      const operationId = 'journal-stale-save';
      const input = {
        kind: 'save' as const, operationId, workspaceId: workspace.id, message: 'm',
        messageSha256: createHash('sha256').update('m').digest('hex'),
      };
      const prepared: OperationRecord = {
        schema: 2, kind: 'save', operationId, input,
        data: {
          schema: 1, kind: 'save', operationId, workspaceId: workspace.id,
          messageSha256: input.messageSha256, status: 'prepared',
        },
      };
      const stale = await makeOperationJournal(repositoryDir).claim(input, prepared);
      const winner = await makeOperationJournal(repositoryDir).claim(input, prepared);
      const completed: OperationRecord = {
        ...prepared,
        data: { ...prepared.data, status: 'completed', version: fixture.published, noChange: true },
      };
      expect((await makeOperationJournal(repositoryDir).replace(winner, completed)).kind).toBe('written');
      const selected = await readOperationFact(repositoryDir, operationId);

      const staleResult = await makeOperationJournal(repositoryDir).replace(stale, prepared);
      expect(staleResult.kind).toBe('advanced');
      expect(staleResult.head).toEqual(selected);
      expect(await readOperationFact(repositoryDir, operationId)).toEqual(selected);
      expect(selected.record).toMatchObject({
        data: { status: 'completed', version: fixture.published, noChange: true },
      });
    });
  });

  it('rejects a cross-kind identity collision before writes and preserves the original fact', async () => {
    await withRepository('phase2333-journal-collision-', async fixture => {
      const { store, repositoryDir } = fixture;
      const operationId = 'journal-identity-collision';
      const workspace = await store.begin({ operationId, base: fixture.published });
      const original = await readOperationFact(repositoryDir, operationId);
      const branch = git(repositoryDir, 'rev-parse', `refs/version/workspaces/${workspace.id}`);

      await expect(store.save({ workspaceId: workspace.id, operationId, message: 'cross-kind' }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      expect(await readOperationFact(repositoryDir, operationId)).toEqual(original);
      expect(original.record).toMatchObject({ kind: 'begin', state: 'ready', operationId });
      expect(git(repositoryDir, 'rev-parse', `refs/version/workspaces/${workspace.id}`)).toBe(branch);
      await expect(store.inspectOperation(operationId)).resolves.toEqual({
        kind: 'workspace', operationId, workspaceId: workspace.id, path: workspace.path,
        base: fixture.published,
      });
    });
  });
});
