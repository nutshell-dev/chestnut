import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import { createRepositoryFixture, treeFact, type RepositoryFixture } from './helpers/repository-fixture.js';
import { GIT_ENV, git, gitNoFsync } from './helpers/git-trace.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';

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

function operationRef(operationId: string): string {
  return `refs/version/operations/${createHash('sha256').update(operationId).digest('hex')}`;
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
  const blob = gitInput(repositoryDir, '{broken-json', 'hash-object', '-w', '--stdin');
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

/** WORKSPACE-SCOPE: exact target reads, no journal scan, fresh observations, loud failures. */
describe.concurrent('Phase2333 A2 WORKSPACE-SCOPE', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('touches only the target while unrelated history grows and contains corruption', async () => {
    await withRepository('phase2333-workspace-scope-', async fixture => {
      const operationId = 'scoped-target';
      const target = await fixture.store.begin({ operationId, base: fixture.published });
      for (let index = 0; index < 3; index++) {
        const unrelated = await fixture.store.begin({
          operationId: `scoped-unrelated-begin-${index}`, base: fixture.published,
        });
        await fixture.store.save({
          workspaceId: unrelated.id, operationId: `scoped-unrelated-save-${index}`, message: 'unrelated',
        });
      }
      const damaged = corruptOperation(fixture.repositoryDir, 'scoped-unrelated-save-2');

      const trace = traceGit();
      const reopened = await fixture.reopen({ exec: trace.execute });
      trace.calls.length = 0;
      await expect(reopened.begin({ operationId, base: fixture.published })).resolves.toEqual(target);
      fsSync.writeFileSync(path.join(target.path, 'scoped.txt'), 'scoped target\n');
      const saved = await reopened.save({
        workspaceId: target.id, operationId: 'scoped-target-save', message: 'scoped target',
      });
      await expect(reopened.inspectOperation('scoped-target-save')).resolves.toMatchObject({
        kind: 'save', status: 'completed', workspaceId: target.id, version: saved,
      });

      expect(trace.calls.some(call => call.args.includes('refs/version/operations/'))).toBe(false);
      expect(trace.calls.some(call => call.args.includes(damaged) ||
        call.args.includes(`${damaged}:record.json`))).toBe(false);
      expect(git(fixture.repositoryDir, 'rev-parse', operationRef('scoped-unrelated-save-2'))).toBe(damaged);
    });
  });

  it('uses an exact locator for a valid-shaped miss and no Git for an opaque ID', async () => {
    await withRepository('phase2333-workspace-scope-', async fixture => {
      const trace = traceGit();
      const store = await fixture.reopen({ exec: trace.execute });
      expect(trace.calls.some(call => call.args.includes('refs/version/operations/'))).toBe(false);
      trace.calls.length = 0;
      const missing = `ws-${'a'.repeat(24)}`;

      await expect(store.save({ workspaceId: missing, operationId: 'missing-save', message: 'missing' }))
        .rejects.toMatchObject({ kind: 'unknown_workspace' });
      expect(trace.calls).toHaveLength(1);
      expect(trace.calls[0]?.args).toContain('for-each-ref');
      expect(trace.calls[0]?.args.at(-1)).toBe(workspaceLocator(missing));
      expect(trace.calls.some(call => call.args.includes('refs/version/operations/'))).toBe(false);

      await expect(store.save({ workspaceId: 'opaque-id', operationId: 'opaque-save', message: 'opaque' }))
        .rejects.toMatchObject({ kind: 'unknown_workspace' });
      expect(trace.calls).toHaveLength(1);
      expect(git(fixture.repositoryDir, 'for-each-ref', '--format=%(refname)', operationRef('missing-save')))
        .toBe('');
    });
  });

  it('does not cache absence or a previously valid mutable binding across calls', async () => {
    await withRepository('phase2333-workspace-scope-', async fixture => {
      const operationId = 'fresh-target';
      const reader = fixture.store;
      await expect(reader.inspectOperation(operationId)).resolves.toEqual({
        kind: 'unknown', operationId,
      });

      const writer = await fixture.reopen();
      const workspace = await writer.begin({ operationId, base: fixture.published });
      await expect(reader.inspectOperation(operationId)).resolves.toMatchObject({
        kind: 'workspace', operationId, workspaceId: workspace.id,
      });

      const locator = workspaceLocator(workspace.id);
      gitNoFsync(fixture.repositoryDir, 'update-ref', '-d', locator);
      await expect(reader.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'observation_failed', context: { operationId },
      });
    });
  });

  it('preserves a real target-query failure and performs no writes', async () => {
    await withRepository('phase2333-workspace-scope-', async fixture => {
      const operationId = 'failed-target-query';
      const workspace = await fixture.store.begin({ operationId, base: fixture.published });
      const locator = workspaceLocator(workspace.id);
      const cause = Object.assign(new Error('injected scoped locator read failure'), {
        exitCode: 128, output: 'injected scoped locator read failure',
      });
      const fault = injectGitFault(
        args => args.includes('for-each-ref') && args.at(-1) === locator,
        { cause },
      );
      const reader = await fixture.reopen({ exec: fault.execute });
      const before = treeFact(fixture.root);

      await expect(reader.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'observation_failed', cause, context: { operationId },
      });
      expect(fault.faultHit()).toBe(true);
      expect(treeFact(fixture.root)).toBe(before);
    });
  });
});
