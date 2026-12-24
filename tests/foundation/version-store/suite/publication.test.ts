import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import type {
  PublishInput,
  VersionId,
  VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import { createBarrier } from './helpers/barrier.js';
import { decodeRefCommands, injectGitFault } from './helpers/fault-injection.js';
import { git, gitNoFsync } from './helpers/git-trace.js';
import {
  createRepositoryFixture,
  createSeededRepositoryFixture,
  publishedRef,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import {
  beginEdit,
  publishCandidate,
  publishFiles,
  writeFiles,
} from './helpers/workspace-fixture.js';

const REAL_EXEC = realExec;
const PREFIX = 'skills/a';
const FILE = `${PREFIX}/SKILL.md`;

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

const seedSkillsAV1 = async (f: RepositoryFixture): Promise<void> => {
  await publishFiles(f.store, 'seed', PREFIX, { [FILE]: 'v1\n' }, null);
};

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

async function requiredRevision(
  store: VersionStore,
  version: VersionId,
  prefix = PREFIX,
): Promise<VersionId> {
  const revision = await store.pathRevision(version, prefix);
  if (revision === null) throw new Error(`missing path revision: ${version} ${prefix}`);
  return revision;
}

function input(
  operationId: string,
  candidate: VersionId,
  expectedPathRevision: VersionId | null,
  prefix = PREFIX,
): PublishInput {
  return {
    operationId,
    candidate,
    prefix,
    expectedPathRevision,
    metadata: `metadata:${operationId}`,
  };
}

function isPublishCommit(args: readonly string[]): boolean {
  const message = args.indexOf('-m');
  return args.includes('commit-tree') && message >= 0
    && String(args[message + 1]).startsWith('publish ');
}

function isPublishedCas(args: readonly string[], stdin?: string): boolean {
  return decodeRefCommands(args, stdin).some(command =>
    command.kind === 'update' && command.ref === 'refs/version/published');
}

describe.concurrent('VS-PUBLICATION', () => {
  it('publishes the real tree with the old published parent and operation id', async () => {
    await withRepository('publication-success-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'success', root => {
        writeFiles(root, { [FILE]: 'v1\n' });
      });

      const result = await publishCandidate(f.store, 'success', candidate, PREFIX, null);
      const current = await f.store.readPublished();
      expect(result).toEqual({ kind: 'published', version: current });
      expect(current).not.toBe(base);
      expect(publishedRef(f.repositoryDir)).toBe(current);
      expect(git(f.repositoryDir, 'rev-parse', `${current}^`)).toBe(base);
      expect(git(f.repositoryDir, 'show', `${current}:${FILE}`)).toBe('v1');
      expect(git(f.repositoryDir, 'log', '-1', '--format=%B', current))
        .toContain('operation-id: success-publish');
      expect(await f.store.pathRevision(current, PREFIX)).toBe(current);
    });
  });

  it('replays identical input without advancing and rejects input drift', async () => {
    await withSeededRepository('publication-idempotency-', 'pub-skills-a-v1', seedSkillsAV1, async f => {
      const base = f.published;
      const revision = await requiredRevision(f.store, base);
      const { candidate } = await beginEdit(f.store, base, 'replay', root => {
        writeFiles(root, { [FILE]: 'v2\n' });
      });
      const request = input('replay-publish', candidate, revision);

      const first = await f.store.publish(request);
      expect(first.kind).toBe('published');
      const head = await f.store.readPublished();
      expect(await f.store.publish(request)).toEqual(first);
      expect(await f.store.readPublished()).toBe(head);

      const { candidate: drifted } = await beginEdit(f.store, base, 'drift', root => {
        writeFiles(root, { [FILE]: 'v3\n' });
      });
      await expect(f.store.publish({ ...request, candidate: drifted }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      expect(await f.store.readPublished()).toBe(head);
      expect(await f.store.inspectOperation(request.operationId)).toMatchObject({
        kind: 'publish', status: 'completed', result: first,
      });
    });
  });

  it('loses a barrier-controlled same-path CAS with current published identity and GC-reachable candidate', async () => {
    await withSeededRepository('publication-stale-race-', 'pub-skills-a-v1', seedSkillsAV1, async f => {
      const base = f.published;
      const revision = await requiredRevision(f.store, base);
      const { candidate: candidateA } = await beginEdit(f.store, base, 'winner', root => {
        writeFiles(root, { [FILE]: 'winner\n' });
      });
      const { candidate: candidateB } = await beginEdit(f.store, base, 'loser', root => {
        writeFiles(root, { [FILE]: 'loser\n' });
      });
      const requestA = input('winner-publish', candidateA, revision);
      const requestB = input('loser-publish', candidateB, revision);
      const barrier = createBarrier();
      let armed = false;
      const injection = injectGitFault(
        args => armed && isPublishCommit(args),
        { warning: '' },
        barrier,
      );
      const exec: typeof realExec = async (file, args, options) => armed
        ? injection.execute(file, args, options)
        : REAL_EXEC(file, args, options);
      const storeB = await f.reopen({ exec });
      armed = true;
      const pendingB = storeB.publish(requestB);
      try {
        await barrier.waitUntilReached();
        const winner = await f.store.publish(requestA);
        expect(winner.kind).toBe('published');
        if (winner.kind !== 'published') throw new Error('winner must publish');
        const current = await f.store.readPublished();
        expect(current).toBe(winner.version);
        expect(current).not.toBe(base);

        barrier.release();
        const loser = await pendingB;
        barrier.assertReached();
        expect(injection.faultHit()).toBe(true);
        expect(loser).toEqual({
          kind: 'conflict',
          current,
          retainedCandidate: candidateB,
        });
        expect(loser.kind === 'conflict' && loser.current).not.toBe(revision);
        expect(git(f.repositoryDir, 'show', `${current}:${FILE}`)).toBe('winner');

        gitNoFsync(f.repositoryDir, 'gc', '--prune=now');
        expect(git(f.repositoryDir, 'show', `${candidateB}:${FILE}`)).toBe('loser');
        expect(await storeB.publish(requestB)).toEqual(loser);
        expect(await f.store.readPublished()).toBe(current);
      } finally {
        if (barrier.reached()) barrier.release();
        await Promise.allSettled([pendingB]);
      }
    });
  });

  it('rejects an ABA stale path revision even when the published bytes returned', async () => {
    await withRepository('publication-aba-', async f => {
      const first = await publishFiles(f.store, 'aba-v1', PREFIX, { [FILE]: 'X\n' }, null);
      const revision1 = await requiredRevision(f.store, first.version);
      const second = await publishFiles(
        f.store, 'aba-v2', PREFIX, { [FILE]: 'Y\n' }, revision1,
      );
      const revision2 = await requiredRevision(f.store, second.version);
      const third = await publishFiles(
        f.store, 'aba-v3', PREFIX, { [FILE]: 'X\n' }, revision2,
      );
      const revision3 = await requiredRevision(f.store, third.version);
      expect(revision3).not.toBe(revision1);
      expect(git(f.repositoryDir, 'rev-parse', `${first.version}^{tree}`))
        .toBe(git(f.repositoryDir, 'rev-parse', `${third.version}^{tree}`));

      const { candidate } = await beginEdit(f.store, third.version, 'aba-stale', root => {
        writeFiles(root, { [FILE]: 'stale\n' });
      });
      const conflict = await f.store.publish(input('aba-stale-publish', candidate, revision1));
      expect(conflict).toEqual({
        kind: 'conflict', current: third.version, retainedCandidate: candidate,
      });
      expect(git(f.repositoryDir, 'show', `${third.version}:${FILE}`)).toBe('X');
    });
  });

  it('recomposes disjoint prefixes after a real CAS race and preserves both subtrees', async () => {
    await withRepository('publication-disjoint-race-', async f => {
      const seededA = await publishFiles(f.store, 'seed-a', 'skills/a', { [FILE]: 'a0\n' }, null);
      const revisionA = await requiredRevision(f.store, seededA.version, 'skills/a');
      const seededB = await publishFiles(
        f.store, 'seed-b', 'skills/b', { 'skills/b/SKILL.md': 'b0\n' }, null,
      );
      const base = seededB.version;
      const revisionB = await requiredRevision(f.store, base, 'skills/b');
      const { candidate: candidateA } = await beginEdit(f.store, base, 'disjoint-a', root => {
        writeFiles(root, { [FILE]: 'a1\n' });
      });
      const { candidate: candidateB } = await beginEdit(f.store, base, 'disjoint-b', root => {
        writeFiles(root, { 'skills/b/SKILL.md': 'b1\n' });
      });
      const requestA = input('disjoint-a-publish', candidateA, revisionA, 'skills/a');
      const requestB = input('disjoint-b-publish', candidateB, revisionB, 'skills/b');
      const barrier = createBarrier();
      let armed = false;
      let publishedCas = 0;
      const injection = injectGitFault(
        (args, stdin) => armed && isPublishedCas(args, stdin),
        { warning: '' },
        barrier,
      );
      const exec: typeof realExec = async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (armed && file === 'git' && isPublishedCas(args, stdin)) publishedCas++;
        return armed
          ? injection.execute(file, args, options)
          : REAL_EXEC(file, args, options);
      };
      const storeB = await f.reopen({ exec });
      armed = true;
      const pendingB = storeB.publish(requestB);
      try {
        await barrier.waitUntilReached();
        const resultA = await f.store.publish(requestA);
        expect(resultA.kind).toBe('published');
        if (resultA.kind !== 'published') throw new Error('A must publish');
        barrier.release();
        const resultB = await pendingB;
        barrier.assertReached();
        expect(injection.faultHit()).toBe(true);
        expect(resultB.kind).toBe('published');
        expect(publishedCas).toBe(2);

        const head = await f.store.readPublished();
        expect(resultB).toEqual({ kind: 'published', version: head });
        expect(git(f.repositoryDir, 'rev-parse', `${head}^`)).toBe(resultA.version);
        expect(git(f.repositoryDir, 'show', `${head}:${FILE}`)).toBe('a1');
        expect(git(f.repositoryDir, 'show', `${head}:skills/b/SKILL.md`)).toBe('b1');
      } finally {
        if (barrier.reached()) barrier.release();
        await Promise.allSettled([pendingB]);
      }
    });
  });

  it('exhausts a real published lock as busy with the original id, then continues prepared work', async () => {
    await withSeededRepository('publication-busy-', 'pub-skills-a-v1', seedSkillsAV1, async f => {
      const base = f.published;
      const revision = await requiredRevision(f.store, base);
      const { candidate } = await beginEdit(f.store, base, 'busy', root => {
        writeFiles(root, { [FILE]: 'v2\n' });
      });
      const request = input('busy-original-operation', candidate, revision);
      let publishedCas = 0;
      const exec: typeof realExec = async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (file === 'git' && isPublishedCas(args, stdin)) publishedCas++;
        return REAL_EXEC(file, args, options);
      };
      const busyStore = await f.reopen({ exec });
      const lockPath = path.join(
        f.repositoryDir, '.git', 'refs', 'version', 'published.lock',
      );
      fsSync.writeFileSync(lockPath, 'held by a real Git ref lock\n');
      try {
        const busy = await busyStore.publish(request);
        expect(busy).toEqual({ kind: 'busy', operationId: request.operationId });
        expect(publishedCas).toBe(3);
        expect(await f.store.readPublished()).toBe(base);
        expect(await f.store.inspectOperation(request.operationId)).toMatchObject({
          kind: 'publish',
          operationId: request.operationId,
          status: 'prepared',
          result: undefined,
          metadata: request.metadata,
        });
        expect((await f.readEvents()).some(([type]) => type === 'snapshot_version_publish_conflict')).toBe(false);
      } finally {
        fsSync.rmSync(lockPath, { force: true });
      }

      const recovered = await busyStore.publish(request);
      expect(recovered.kind).toBe('published');
      if (recovered.kind !== 'published') throw new Error('busy continuation must publish');
      expect(publishedCas).toBe(4);
      expect(await f.store.readPublished()).toBe(recovered.version);
      expect(git(f.repositoryDir, 'show', `${recovered.version}:${FILE}`)).toBe('v2');
      expect(await f.store.inspectOperation(request.operationId)).toMatchObject({
        kind: 'publish', status: 'completed', result: recovered,
      });
    });
  });

  it('does not let a null expected revision overwrite existing path history', async () => {
    await withSeededRepository('publication-null-', 'pub-skills-a-v1', seedSkillsAV1, async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'null', root => {
        writeFiles(root, { [FILE]: 'v2\n' });
      });
      const result = await f.store.publish(input('null-publish', candidate, null));
      expect(result).toEqual({
        kind: 'conflict', current: base, retainedCandidate: candidate,
      });
      expect(await f.store.readPublished()).toBe(base);
      expect(git(f.repositoryDir, 'show', `${base}:${FILE}`)).toBe('v1');
      expect(git(f.repositoryDir, 'show', `${candidate}:${FILE}`)).toBe('v2');
    });
  });

  it('rejects an out-of-scope candidate without publishing or losing its bytes', async () => {
    await withRepository('publication-scope-', async f => {
      const seeded = await publishFiles(f.store, 'seed', PREFIX, { [FILE]: 'v1\n' }, null);
      const revision = await requiredRevision(f.store, seeded.version);
      const { candidate } = await beginEdit(f.store, seeded.version, 'scope', root => {
        writeFiles(root, {
          [FILE]: 'v2\n',
          'skills/other/SKILL.md': 'outside\n',
        });
      });
      const request = input('scope-publish', candidate, revision);
      await expect(f.store.publish(request)).rejects.toMatchObject({
        kind: 'candidate_out_of_scope',
      });
      expect(await f.store.readPublished()).toBe(seeded.version);
      expect(git(f.repositoryDir, 'show', `${seeded.version}:${FILE}`)).toBe('v1');
      expect(() => git(f.repositoryDir, 'show', `${seeded.version}:skills/other/SKILL.md`))
        .toThrow();

      gitNoFsync(f.repositoryDir, 'gc', '--prune=now');
      expect(git(f.repositoryDir, 'show', `${candidate}:${FILE}`)).toBe('v2');
      expect(git(f.repositoryDir, 'show', `${candidate}:skills/other/SKILL.md`)).toBe('outside');
    });
  });
});
