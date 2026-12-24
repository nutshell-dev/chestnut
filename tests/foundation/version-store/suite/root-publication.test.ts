import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import {
  VersionStoreError,
  type RootPublishInput,
  type VersionId,
  type VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import { OPERATION_RECORD_MAX_ATTEMPTS } from '../../../../src/foundation/version-store/operation-records.js';
import { createBarrier } from './helpers/barrier.js';
import {
  decodeRefCommands,
  expectRawSignalFailure,
  injectGitFault,
  makeSignalFailure,
} from './helpers/fault-injection.js';
import { git, gitNoFsync } from './helpers/git-trace.js';
import {
  createRepositoryFixture,
  createSeededRepositoryFixture,
  treeFact,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { readOperationFact } from '../operation-test-helper.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';

const REAL_EXEC = processExec.exec;
const FILE = 'skills/a/SKILL.md';
const PUBLISHED = 'refs/version/published';
const OPERATIONS = 'refs/version/operations/';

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

async function withSeededRepository(
  prefix: string,
  templateKey: string,
  seed: (fixture: RepositoryFixture) => Promise<void>,
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createSeededRepositoryFixture(templateKey, seed, { prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

const seedRootAbaV3 = async (f: RepositoryFixture): Promise<void> => {
  const initial = f.published;
  const { candidate: a } = await beginEdit(f.store, initial, 'root-aba-a', root => {
    writeFiles(root, { [FILE]: 'X\n' });
  });
  const versionA = await publishedVersion(f.store, input('root-aba-a-publish', a, initial));
  const { candidate: b } = await beginEdit(f.store, versionA, 'root-aba-b', root => {
    writeFiles(root, { [FILE]: 'Y\n' });
  });
  const versionB = await publishedVersion(f.store, input('root-aba-b-publish', b, versionA));
  const { candidate: c } = await beginEdit(f.store, versionB, 'root-aba-c', root => {
    writeFiles(root, { [FILE]: 'X\n' });
  });
  await publishedVersion(f.store, input('root-aba-c-publish', c, versionB));
};

function input(operationId: string, candidate: VersionId, expected: VersionId): RootPublishInput {
  return { operationId, candidate, expected, metadata: `metadata:${operationId}` };
}

async function publishedVersion(store: VersionStore, request: RootPublishInput): Promise<VersionId> {
  const result = await store.publishRoot(request);
  if (result.kind !== 'published') throw new Error(`expected published, got ${JSON.stringify(result)}`);
  return result.version;
}

function isPublishedCas(args: readonly string[], stdin?: string): boolean {
  return decodeRefCommands(args, stdin).some(command =>
    command.kind === 'update' && command.ref === PUBLISHED);
}

describe.concurrent('VS-ROOT-PUBLICATION', () => {
  it('publishes a root commit whose parent is expected and whose tree equals the candidate tree', async () => {
    await withRepository('root-publication-success-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-success', root => {
        writeFiles(root, { [FILE]: 'root v1\n' });
      });

      const version = await publishedVersion(f.store, input('root-success-publish', candidate, base));

      expect(version).not.toBe(candidate);
      expect(await f.store.readPublished()).toBe(version);
      expect(git(f.repositoryDir, 'rev-parse', `${version}^`)).toBe(base);
      expect(git(f.repositoryDir, 'rev-parse', `${version}^{tree}`))
        .toBe(git(f.repositoryDir, 'rev-parse', `${candidate}^{tree}`));
      expect(git(f.repositoryDir, 'show', `${version}:${FILE}`)).toBe('root v1');
      expect(await f.store.history('skills/a')).toEqual([
        { version, operationId: 'root-success-publish', committedAt: expect.any(String) },
      ]);
      const published = (await f.readEvents()).find(([type, ...cols]) =>
        type === 'snapshot_version_published' && cols.includes('operationKind=root_publish'));
      expect(published).toBeDefined();
      expect(published?.some(col => String(col).startsWith('prefix='))).toBe(false);
    });
  });

  it('returns the other generation after a real CAS race and retains an exportable candidate', async () => {
    await withRepository('root-publication-race-', async f => {
      const base = f.published;
      const { candidate: winnerCandidate } = await beginEdit(f.store, base, 'root-winner', root => {
        writeFiles(root, { [FILE]: 'winner\n' });
      });
      const { candidate: loserCandidate } = await beginEdit(f.store, base, 'root-loser', root => {
        writeFiles(root, { [FILE]: 'loser\n' });
      });
      const barrier = createBarrier();
      const injected = injectGitFault(
        (args, stdin) => isPublishedCas(args, stdin), { warning: '' }, barrier,
      );
      const losingStore = await f.reopen({ exec: injected.execute });
      const pending = losingStore.publishRoot(input('root-loser-publish', loserCandidate, base));
      try {
        await barrier.waitUntilReached();
        const winnerVersion = await publishedVersion(f.store, input('root-winner-publish', winnerCandidate, base));
        barrier.release();

        await expect(pending).resolves.toEqual({
          kind: 'conflict', current: winnerVersion, retainedCandidate: loserCandidate,
        });
        barrier.assertReached();
        expect(injected.faultHit()).toBe(true);
        expect(await f.store.readPublished()).toBe(winnerVersion);
        const destination = path.join(f.root, 'retained-export');
        await f.store.exportVersion(loserCandidate, 'skills/a', destination);
        expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe('loser\n');
      } finally {
        if (barrier.reached()) barrier.release();
        await Promise.allSettled([pending]);
      }
    });
  });

  it('returns conflict after an unknown published CAS outcome when another writer advanced expected', async () => {
    await withRepository('root-publication-unknown-race-', async f => {
      const base = f.published;
      const { candidate: winnerCandidate } = await beginEdit(f.store, base, 'root-unknown-winner', root => {
        writeFiles(root, { [FILE]: 'winner\n' });
      });
      const { candidate: loserCandidate } = await beginEdit(f.store, base, 'root-unknown-loser', root => {
        writeFiles(root, { [FILE]: 'loser\n' });
      });
      const request = input('root-unknown-loser-publish', loserCandidate, base);
      const barrier = createBarrier();
      const failure = makeSignalFailure('root-publish-cas-race');
      const injected = injectGitFault(
        (args, stdin) => isPublishedCas(args, stdin), { cause: failure.cause }, barrier,
      );
      const losingStore = await f.reopen({ exec: injected.execute });
      const pending = losingStore.publishRoot(request);
      try {
        await barrier.waitUntilReached();
        const winnerVersion = await publishedVersion(f.store, input('root-unknown-winner-publish', winnerCandidate, base));
        barrier.release();

        const result = {
          kind: 'conflict', current: winnerVersion, retainedCandidate: loserCandidate,
        } as const;
        await expect(pending).resolves.toEqual(result);
        barrier.assertReached();
        expect(injected.faultHit()).toBe(true);
        expect(await f.store.readPublished()).toBe(winnerVersion);
        expect(await f.store.inspectOperation(request.operationId)).toEqual({
          kind: 'root_publish', operationId: request.operationId, status: 'completed',
          result, metadata: request.metadata,
        });
      } finally {
        if (barrier.reached()) barrier.release();
        await Promise.allSettled([pending]);
      }
    });
  });

  it('does not spend operation record contention budget on repeated published guard changes', async () => {
    await withRepository('root-publication-guard-retry-', async f => {
      const base = f.published;
      const { candidate: loserCandidate } = await beginEdit(f.store, base, 'root-guard-loser', root => {
        writeFiles(root, { [FILE]: 'loser\n' });
      });
      const { candidate: winnerCandidate } = await beginEdit(f.store, base, 'root-guard-winner', root => {
        writeFiles(root, { [FILE]: 'winner\n' });
      });
      const winnerVersion = await publishedVersion(f.store, input('root-guard-winner-publish', winnerCandidate, base));

      const successors: VersionId[] = [];
      const winnerTree = gitNoFsync(f.repositoryDir, 'rev-parse', `${winnerVersion}^{tree}`);
      let currentGeneration = winnerVersion;
      for (let index = 0; index < OPERATION_RECORD_MAX_ATTEMPTS + 1; index++) {
        const next = gitNoFsync(
          f.repositoryDir,
          'commit-tree',
          winnerTree,
          '-p',
          currentGeneration,
          '-m',
          `root-guard-successor-${index}`,
        ) as VersionId;
        successors.push(next);
        currentGeneration = next;
      }

      const request = input('root-guard-loser-publish', loserCandidate, base);
      let receiptAttempts = 0;
      let guardChanges = 0;
      const exec: typeof REAL_EXEC = async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        const commands = file === 'git' ? decodeRefCommands(args, stdin) : [];
        const operationUpdate = commands.find(command =>
          command.kind === 'update' && command.ref.startsWith(OPERATIONS));
        const publishedGuard = commands.find(command =>
          command.kind === 'verify' && command.ref === PUBLISHED);
        // Only a terminal receipt updates the operation ref while verifying published.
        // Advance the real guard before update-ref so this receipt loses purely on generation.
        if (operationUpdate !== undefined && publishedGuard !== undefined) {
          receiptAttempts++;
          const successor = successors[guardChanges];
          if (successor !== undefined) {
            gitNoFsync(f.repositoryDir, 'update-ref', PUBLISHED, successor, publishedGuard.expected);
            currentGeneration = successor;
            guardChanges++;
          }
        }
        return REAL_EXEC(file, args, options);
      };
      const losingStore = await f.reopen({ exec });

      const finalGeneration = currentGeneration;
      const result = {
        kind: 'conflict', current: finalGeneration, retainedCandidate: loserCandidate,
      } as const;
      await expect(losingStore.publishRoot(request)).resolves.toEqual(result);
      expect(guardChanges).toBe(OPERATION_RECORD_MAX_ATTEMPTS + 1);
      expect(receiptAttempts).toBe(OPERATION_RECORD_MAX_ATTEMPTS + 2);
      expect(await f.store.readPublished()).toBe(finalGeneration);
      expect(await f.store.inspectOperation(request.operationId)).toEqual({
        kind: 'root_publish', operationId: request.operationId, status: 'completed',
        result, metadata: request.metadata,
      });
    });
  });

  it('rejects a stale candidate even when expected names the latest generation', async () => {
    await withRepository('root-publication-stale-candidate-', async f => {
      const base = f.published;
      const { candidate: stale } = await beginEdit(f.store, base, 'root-stale', root => {
        writeFiles(root, { [FILE]: 'stale\n' });
      });
      const { candidate: latest } = await beginEdit(f.store, base, 'root-latest', root => {
        writeFiles(root, { [FILE]: 'latest\n' });
      });
      const latestVersion = await publishedVersion(f.store, input('root-latest-publish', latest, base));

      const error = await f.store.publishRoot(input('root-stale-publish', stale, latestVersion))
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'invalid_argument',
        context: { operationId: 'root-stale-publish', commit: { kind: 'not_applied' } },
      });
      expect(await f.store.readPublished()).toBe(latestVersion);
      expect(git(f.repositoryDir, 'show', `${latestVersion}:${FILE}`)).toBe('latest');
      expect(git(f.repositoryDir, 'show', `${stale}:${FILE}`)).toBe('stale');
    });
  });

  it('rejects an old expected generation after ABA even when the trees match again', async () => {
    await withSeededRepository('root-publication-aba-', 'root-pub-aba-v3', seedRootAbaV3, async f => {
      const versionC = f.published;
      const versionB = git(f.repositoryDir, 'rev-parse', `${versionC}^`) as VersionId;
      const versionA = git(f.repositoryDir, 'rev-parse', `${versionB}^`) as VersionId;
      const { candidate: stale } = await beginEdit(f.store, versionA, 'root-aba-stale', root => {
        writeFiles(root, { [FILE]: 'stale\n' });
      });
      expect(git(f.repositoryDir, 'rev-parse', `${versionA}^{tree}`))
        .toBe(git(f.repositoryDir, 'rev-parse', `${versionC}^{tree}`));

      await expect(f.store.publishRoot(input('root-aba-stale-publish', stale, versionA))).resolves.toEqual({
        kind: 'conflict', current: versionC, retainedCandidate: stale,
      });
      expect(await f.store.readPublished()).toBe(versionC);
    });
  });

  it('returns conflict instead of old expected when advanced generation already has candidate tree', async () => {
    await withRepository('root-publication-same-tree-advance-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-same-tree-cand', root => {
        writeFiles(root, { [FILE]: 'matching-generation\n' });
      });
      const { candidate: intermediate } = await beginEdit(f.store, base, 'root-same-tree-mid', root => {
        writeFiles(root, { [FILE]: 'intermediate-generation\n' });
      });
      const versionV1 = await publishedVersion(f.store, input('root-same-tree-v1-publish', intermediate, base));
      const { candidate: successor } = await beginEdit(f.store, versionV1, 'root-same-tree-succ', root => {
        writeFiles(root, { [FILE]: 'matching-generation\n' });
      });
      const versionV2 = await publishedVersion(f.store, input('root-same-tree-v2-publish', successor, versionV1));
      expect(git(f.repositoryDir, 'rev-parse', `${candidate}^{tree}`))
        .toBe(git(f.repositoryDir, 'rev-parse', `${versionV2}^{tree}`));
      expect(versionV2).not.toBe(base);

      await expect(f.store.publishRoot(input('root-same-tree-stale-publish', candidate, base))).resolves.toEqual({
        kind: 'conflict', current: versionV2, retainedCandidate: candidate,
      });
      expect(await f.store.readPublished()).toBe(versionV2);
      expect(await f.store.inspectOperation('root-same-tree-stale-publish')).toMatchObject({
        kind: 'root_publish', status: 'completed',
        result: { kind: 'conflict', current: versionV2, retainedCandidate: candidate },
      });
    });
  });

  it('records noChange without advancing the ref and replays without any repository write', async () => {
    await withRepository('root-publication-nochange-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-nochange');
      expect(candidate).toBe(base);
      const request = input('root-nochange-publish', candidate, base);
      const candidateRefsBefore = git(f.repositoryDir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/version/candidates/');
      let publishedCas = 0;
      const countingStore = await f.reopen({ exec: async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (file === 'git' && isPublishedCas(args, stdin)) publishedCas++;
        return REAL_EXEC(file, args, options);
      } });

      await expect(countingStore.publishRoot(request)).resolves.toEqual({ kind: 'published', version: base });
      expect(publishedCas).toBe(0);
      expect(git(f.repositoryDir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/version/candidates/'))
        .toBe(candidateRefsBefore);
      const noChangeRecord = await readOperationFact(f.repositoryDir, request.operationId);
      expect(noChangeRecord.record.kind === 'root_publish' && noChangeRecord.record.data.attempts).toEqual([]);
      expect(await f.store.readPublished()).toBe(base);
      expect(await f.store.inspectOperation(request.operationId)).toEqual({
        kind: 'root_publish', operationId: request.operationId, status: 'completed',
        result: { kind: 'published', version: base }, metadata: request.metadata,
      });
      const before = treeFact(f.repositoryDir);
      await expect(f.store.publishRoot(request)).resolves.toEqual({ kind: 'published', version: base });
      expect(treeFact(f.repositoryDir)).toBe(before);
      expect(await f.store.readPublished()).toBe(base);

      const sameTreeCandidate = gitNoFsync(
        f.repositoryDir, 'commit-tree', git(f.repositoryDir, 'rev-parse', `${base}^{tree}`),
        '-p', base, '-m', 'root noChange with a distinct commit',
      ) as VersionId;
      gitNoFsync(f.repositoryDir, 'update-ref', 'refs/version/candidates/root-nochange-same-tree', sameTreeCandidate);
      await expect(f.store.publishRoot(input('root-nochange-same-tree-publish', sameTreeCandidate, base)))
        .resolves.toEqual({ kind: 'published', version: base });
      expect(await f.store.readPublished()).toBe(base);
    });
  });

  it('keeps an unknown CAS outcome distinct from conflict and retains the prepared attempt', async () => {
    await withRepository('root-publication-unknown-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-unknown', root => {
        writeFiles(root, { [FILE]: 'unknown\n' });
      });
      const request = input('root-unknown-publish', candidate, base);
      const failure = makeSignalFailure('root-publish-cas');
      const injected = injectGitFault((args, stdin) => isPublishedCas(args, stdin), { cause: failure.cause });
      const failing = await f.reopen({ exec: injected.execute });

      const error = await failing.publishRoot(request).catch((caught: unknown) => caught);

      expect(injected.faultHit()).toBe(true);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure', cause: failure.cause,
        context: { stage: 'publish_commit', operationId: request.operationId, commit: { kind: 'unknown' } },
      });
      expectRawSignalFailure(error, failure);
      expect(await f.store.readPublished()).toBe(base);
      expect(await f.store.inspectOperation(request.operationId)).toEqual({
        kind: 'root_publish', operationId: request.operationId, status: 'prepared',
        result: undefined, metadata: request.metadata,
      });
    });
  });

  it('attributes root, prefix and root publishes to their own operations in history', async () => {
    await withRepository('root-publication-history-', async f => {
      const base = f.published;
      const { candidate: first } = await beginEdit(f.store, base, 'root-hist-1', root => {
        writeFiles(root, { [FILE]: 'one\n' });
      });
      const v1 = await publishedVersion(f.store, input('root-hist-1-publish', first, base));

      const { candidate: second } = await beginEdit(f.store, v1, 'root-hist-2', root => {
        writeFiles(root, { [FILE]: 'two\n' });
      });
      const revision = await f.store.pathRevision(v1, 'skills/a');
      const prefixResult = await f.store.publish({
        operationId: 'root-hist-2-publish', candidate: second, prefix: 'skills/a',
        expectedPathRevision: revision, metadata: 'prefix between roots',
      });
      expect(prefixResult.kind).toBe('published');
      if (prefixResult.kind !== 'published') throw new Error('prefix publish must succeed');

      const { candidate: third } = await beginEdit(f.store, prefixResult.version, 'root-hist-3', root => {
        writeFiles(root, { [FILE]: 'three\n' });
      });
      const v3 = await publishedVersion(f.store, input('root-hist-3-publish', third, prefixResult.version));

      expect(await f.store.history('skills/a')).toEqual([
        { version: v3, operationId: 'root-hist-3-publish', committedAt: expect.any(String) },
        { version: prefixResult.version, operationId: 'root-hist-2-publish', committedAt: expect.any(String) },
        { version: v1, operationId: 'root-hist-1-publish', committedAt: expect.any(String) },
      ]);
    });
  });

  it('replays an interrupted root publish with the commit recorded in its attempt', async () => {
    await withRepository('root-publication-replay-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'root-replay', root => {
        writeFiles(root, { [FILE]: 'replay\n' });
      });
      const request = input('root-replay-publish', candidate, base);
      const failure = makeSignalFailure('root-replay-cas');
      const injected = injectGitFault((args, stdin) => isPublishedCas(args, stdin), { cause: failure.cause });
      const failing = await f.reopen({ exec: injected.execute });
      await expect(failing.publishRoot(request)).rejects.toBeInstanceOf(VersionStoreError);
      expect(injected.faultHit()).toBe(true);
      expect(await f.store.readPublished()).toBe(base);

      const interrupted = await readOperationFact(f.repositoryDir, request.operationId);
      if (interrupted.record.kind !== 'root_publish') throw new Error('root_publish record expected');
      const attempt = interrupted.record.data.attempts[0];
      expect(interrupted.record.data.attempts).toHaveLength(1);
      expect(attempt.base).toBe(base);
      expect(attempt.commit).not.toBe(candidate);

      const recovering = await f.reopen();
      await expect(recovering.publishRoot(request)).resolves.toEqual({ kind: 'published', version: attempt.commit });
      expect(await f.store.readPublished()).toBe(attempt.commit);
      const completed = await readOperationFact(f.repositoryDir, request.operationId);
      expect(completed.record.kind === 'root_publish' && completed.record.data.attempts).toEqual([attempt]);
      expect(await f.store.history('skills/a')).toEqual([
        { version: attempt.commit, operationId: request.operationId, committedAt: expect.any(String) },
      ]);
    });
  });
});
