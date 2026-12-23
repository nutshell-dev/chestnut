import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { GIT_ENV, git, gitNoFsync } from './helpers/git-trace.js';

const REAL_EXEC = realExec;

function traceGit(): { execute: typeof realExec; calls: Array<{ args: readonly string[] }> } {
  const calls: Array<{ args: readonly string[] }> = [];
  const execute = (async (file: string, args: string[], options: unknown) => {
    if (file === 'git') calls.push({ args: [...args] });
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, calls };
}

function injectGitFault(
  predicate: (args: readonly string[]) => boolean,
  fault: { cause: unknown },
): { execute: typeof realExec; faultHit: () => boolean } {
  let hits = 0;
  const execute = (async (file: string, args: string[], options: unknown) => {
    if (file === 'git' && hits === 0 && predicate(args)) {
      hits++;
      throw fault.cause;
    }
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, faultHit: () => hits === 1 };
}

// Test-only observations of the current private journal layout, never public API assertions.
function operationRef(operationId: string): string {
  return `refs/version/operations/${createHash('sha256').update(operationId).digest('hex')}`;
}

function workspaceIdFor(operationId: string): string {
  return `ws-${createHash('sha256').update(`begin:${operationId}`).digest('hex').slice(0, 24)}`;
}

function workspaceLocator(workspaceId: string): string {
  return `refs/version/workspace-records/${workspaceId}`;
}

function gitInput(repositoryDir: string, input: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repositoryDir, env: GIT_ENV, encoding: 'utf8', input,
  }).trim();
}

function corruptOperation(repositoryDir: string, operationId: string): string {
  const ref = operationRef(operationId);
  const previous = git(repositoryDir, 'rev-parse', ref);
  const blob = gitInput(repositoryDir, '{not-json', 'hash-object', '-w', '--stdin');
  const tree = gitInput(repositoryDir, `100644 blob ${blob}\trecord.json\n`, 'mktree');
  const damaged = gitNoFsync(repositoryDir, 'commit-tree', tree, '-p', previous, '-m', 'test-only corruption');
  gitNoFsync(repositoryDir, 'update-ref', ref, damaged, previous);
  return damaged;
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

/** WORKSPACE-IDENTITY: exact authority lookup, reopen, and distinguishable failures. */
describe.concurrent('Phase2333 A2 WORKSPACE-IDENTITY', () => {
  it('reopens the original authority from only the target operation ID', async () => {
    await withRepository('phase2333-workspace-identity-', async fixture => {
      const input = { operationId: 'identity-target', base: fixture.published };
      const first = await fixture.store.begin(input);
      const draft = path.join(first.path, 'draft.txt');
      fsSync.writeFileSync(draft, 'unsaved target bytes\n');
      await fixture.store.begin({ operationId: 'identity-other', base: fixture.published });

      const reopened = await fixture.reopen();
      const second = await reopened.begin(input);
      expect(second).toEqual(first);
      expect(fsSync.readFileSync(path.join(second.path, 'draft.txt'), 'utf8')).toBe('unsaved target bytes\n');
      await expect(reopened.inspectOperation(input.operationId)).resolves.toEqual({
        kind: 'workspace', operationId: input.operationId, workspaceId: first.id,
        path: first.path, base: fixture.published,
      });
    });
  });

  it('distinguishes an absent workspace/operation from an unfinished begin', async () => {
    await withRepository('phase2333-workspace-identity-', async fixture => {
      const absentWorkspace = `ws-${'0'.repeat(24)}`;
      await expect(fixture.store.save({
        workspaceId: absentWorkspace, operationId: 'absent-save', message: 'absent',
      })).rejects.toMatchObject({ kind: 'unknown_workspace' });
      await expect(fixture.store.inspectOperation('absent-operation')).resolves.toEqual({
        kind: 'unknown', operationId: 'absent-operation',
      });

      const operationId = 'unfinished-begin';
      const branch = `refs/version/workspaces/${workspaceIdFor(operationId)}`;
      const cause = new Error('injected interruption before branch creation');
      const fault = injectGitFault(
        args => args.includes('update-ref') && args.includes(branch),
        { cause },
      );
      const interrupted = await fixture.reopen({ exec: fault.execute });
      await expect(interrupted.begin({ operationId, base: fixture.published }))
        .rejects.toMatchObject({ kind: 'backend_failure', cause });
      expect(fault.faultHit()).toBe(true);
      await expect(interrupted.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'observation_failed', context: { operationId },
      });
      expect(git(fixture.repositoryDir, 'for-each-ref', '--format=%(refname)',
        workspaceLocator(workspaceIdFor(operationId)))).toBe('');
    });
  });

  it('distinguishes a wrong binding and an observation failure from absence', async () => {
    await withRepository('phase2333-workspace-identity-', async fixture => {
      const operationId = 'binding-target';
      const target = await fixture.store.begin({ operationId, base: fixture.published });
      await fixture.store.begin({ operationId: 'binding-other', base: fixture.published });
      const canonical = git(fixture.repositoryDir, 'rev-parse', operationRef(operationId));
      const other = git(fixture.repositoryDir, 'rev-parse', operationRef('binding-other'));
      const locator = workspaceLocator(target.id);

      gitNoFsync(fixture.repositoryDir, 'update-ref', locator, other, canonical);
      await expect(fixture.store.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'record_corrupt', context: { operationId },
      });
      expect(git(fixture.repositoryDir, 'rev-parse', locator)).toBe(other);

      gitNoFsync(fixture.repositoryDir, 'update-ref', locator, canonical, other);
      const cause = Object.assign(new Error('injected target locator EIO'), {
        exitCode: 128, output: 'injected target locator EIO',
      });
      const fault = injectGitFault(
        args => args.includes('for-each-ref') && args.at(-1) === locator,
        { cause },
      );
      const observer = await fixture.reopen({ exec: fault.execute });
      await expect(observer.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'observation_failed', cause, context: { operationId },
      });
      expect(fault.faultHit()).toBe(true);
      expect(git(fixture.repositoryDir, 'rev-parse', locator)).toBe(canonical);
    });
  });

  it('allows target reopen and save while an unrelated operation record is corrupt', async () => {
    await withRepository('phase2333-workspace-identity-', async fixture => {
      const operationId = 'target-with-corrupt-neighbor';
      const target = await fixture.store.begin({ operationId, base: fixture.published });
      const unrelated = await fixture.store.begin({ operationId: 'unrelated-begin', base: fixture.published });
      await fixture.store.save({
        workspaceId: unrelated.id, operationId: 'unrelated-save', message: 'unrelated',
      });
      const damaged = corruptOperation(fixture.repositoryDir, 'unrelated-save');
      await expect(fixture.store.inspectOperation('unrelated-save')).rejects.toMatchObject({
        kind: 'record_corrupt',
      });

      const trace = traceGit();
      const reopened = await fixture.reopen({ exec: trace.execute });
      trace.calls.length = 0;
      await expect(reopened.begin({ operationId, base: fixture.published })).resolves.toEqual(target);
      fsSync.writeFileSync(path.join(target.path, 'target.txt'), 'target still works\n');
      const candidate = await reopened.save({
        workspaceId: target.id, operationId: 'target-save', message: 'target still works',
      });
      await expect(reopened.inspectOperation('target-save')).resolves.toMatchObject({
        kind: 'save', status: 'completed', workspaceId: target.id, version: candidate,
      });
      expect(trace.calls.some(call => call.args.includes(damaged) ||
        call.args.includes(`${damaged}:record.json`))).toBe(false);
      expect(git(fixture.repositoryDir, 'rev-parse', operationRef('unrelated-save'))).toBe(damaged);
    });
  });
});
