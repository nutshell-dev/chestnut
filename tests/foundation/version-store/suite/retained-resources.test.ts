import { afterEach, describe, expect, it } from 'vitest';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import {
  createRepositoryFixture,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import {
  beginEdit,
  publishCandidate,
  publishFiles,
  writeFiles,
} from './helpers/workspace-fixture.js';
import { git } from './helpers/git-trace.js';
import { readOperationFact } from '../operation-test-helper.js';

const REAL_EXEC = realExec;

function injectDiagnostic(candidate: string, warning: string): {
  execute: typeof realExec;
  faultHit: () => boolean;
} {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    if (file === 'git' && hits === 0 && args.includes('cat-file') && args.includes('-t') &&
      args.at(-1) === candidate) {
      hits++;
      const result = await REAL_EXEC(file as 'git', args, options as never);
      return { ...result, stderr: (result.stderr ?? '') + warning };
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, faultHit: () => hits === 1 };
}

// Conditional retention obligation: VersionStore's public barrel has no GC/prune/
// reclaim/dispose action. This test proves retention and reachability only; it does
// not invent a reclamation entry point. The test-only Git GC below is an adversarial
// reachability check, not a business operation.

describe('VS-RETAINED-RESOURCES', () => {
  let fixture: RepositoryFixture | undefined;
  afterEach(async () => {
    await fixture?.cleanup();
    fixture = undefined;
  });

  it('retains a conflict candidate, its operation diagnosis and referenced versions after GC', async () => {
    fixture = await createRepositoryFixture({ prefix: 'retained-conflict-', durability: 'real' });
    const { store, repositoryDir } = fixture;
    const seed = await publishFiles(store, 'retained-seed', 'skills/a', {
      'skills/a/SKILL.md': 'seed\n',
    }, null);
    const base = seed.version;
    const pathRevision = await store.pathRevision(base, 'skills/a');
    expect(pathRevision).not.toBeNull();
    const winner = await beginEdit(store, base, 'retained-winner', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'winner\n' });
    });
    const loser = await beginEdit(store, base, 'retained-loser', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'loser retained\n' });
    });
    const winnerResult = await publishCandidate(
      store, 'retained-winner', winner.candidate, 'skills/a', pathRevision,
    );
    expect(winnerResult.kind).toBe('published');
    if (winnerResult.kind !== 'published') throw new Error('winner must publish');

    const warning = 'warning: phase2333-retained-conflict-diagnostic\n';
    const diagnostic = injectDiagnostic(loser.candidate, warning);
    const loserStore = await fixture.reopen({ exec: diagnostic.execute, audit: fixture.audit });
    const conflict = await publishCandidate(
      loserStore, 'retained-loser', loser.candidate, 'skills/a', pathRevision,
    );
    expect(conflict).toEqual({
      kind: 'conflict', current: winnerResult.version, retainedCandidate: loser.candidate,
    });
    expect(diagnostic.faultHit(), 'the conflict action Git boundary must be reached').toBe(true);
    expect((await fixture.readEvents()).some(([type, ...columns]) =>
      type === 'directory_version_backend_diagnostic' && columns.join('\n').includes(warning.trim()))).toBe(true);
    expect(await store.readPublished()).toBe(winnerResult.version);
    expect(git(repositoryDir, 'show', `${winnerResult.version}:skills/a/SKILL.md`)).toBe('winner');
    const retainedRecord = await readOperationFact(repositoryDir, 'retained-loser-publish');
    expect(retainedRecord.record).toMatchObject({
      kind: 'publish', data: { status: 'completed', result: conflict },
    });

    git(repositoryDir, 'gc', '--prune=now');
    expect(git(repositoryDir, 'show', `${loser.candidate}:skills/a/SKILL.md`)).toBe('loser retained');
    expect(git(repositoryDir, 'cat-file', '-t', loser.candidate)).toBe('commit');
    expect(git(repositoryDir, 'cat-file', '-t', base)).toBe('commit');
    expect(git(repositoryDir, 'cat-file', '-t', retainedRecord.revision)).toBe('commit');
    expect(await readOperationFact(repositoryDir, 'retained-loser-publish')).toEqual(retainedRecord);
    await expect(store.inspectOperation('retained-loser-publish')).resolves.toEqual({
      kind: 'publish', operationId: 'retained-loser-publish', status: 'completed', result: conflict,
      metadata: 'metadata:retained-loser',
    });
    expect((await store.history('skills/a')).some(entry => entry.version === winnerResult.version)).toBe(true);
    expect((await store.history('skills/a')).some(entry => entry.version === loser.candidate)).toBe(false);
  });

  it('keeps the conflict candidate reachable through operation record parents alone after GC', async () => {
    fixture = await createRepositoryFixture({ prefix: 'retained-parent-link-', durability: 'real' });
    const { store, repositoryDir } = fixture;
    const seed = await publishFiles(store, 'retained-parent-seed', 'skills/a', {
      'skills/a/SKILL.md': 'seed\n',
    }, null);
    const pathRevision = await store.pathRevision(seed.version, 'skills/a');
    expect(pathRevision).not.toBeNull();
    const winner = await beginEdit(store, seed.version, 'retained-parent-winner', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'winner\n' });
    });
    const loser = await beginEdit(store, seed.version, 'retained-parent-loser', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'loser parent retained\n' });
    });
    await publishCandidate(store, 'retained-parent-winner', winner.candidate, 'skills/a', pathRevision);
    await expect(publishCandidate(
      store, 'retained-parent-loser', loser.candidate, 'skills/a', pathRevision,
    )).resolves.toMatchObject({ kind: 'conflict' });

    const fact = await readOperationFact(repositoryDir, 'retained-parent-loser-publish');
    const reachable = git(repositoryDir, 'rev-list', fact.revision).split('\n');
    expect(reachable).toContain(loser.candidate);

    for (const prefix of ['refs/version/candidates/', 'refs/version/workspaces/']) {
      const refs = git(repositoryDir, 'for-each-ref', '--format=%(refname)', prefix)
        .split('\n').filter(Boolean);
      for (const ref of refs) {
        if (git(repositoryDir, 'rev-parse', ref) === loser.candidate) {
          git(repositoryDir, 'update-ref', '-d', ref);
        }
      }
    }

    git(repositoryDir, 'gc', '--prune=now');
    expect(git(repositoryDir, 'cat-file', '-t', loser.candidate)).toBe('commit');
    expect(git(repositoryDir, 'show', `${loser.candidate}:skills/a/SKILL.md`)).toBe('loser parent retained');
  });
});
