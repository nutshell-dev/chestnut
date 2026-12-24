import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VERSION_GIT_IDENTITY,
  VERSION_GIT_SYNC_ARGS,
} from '../../../../src/foundation/version-store/git-execution-policy.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import { convertOperationsToLegacyFixture } from '../operation-test-helper.js';
import { git, traceGit } from './helpers/git-trace.js';
import {
  createRepositoryLayout,
  openRepository,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';
import { publishFiles, writeFiles } from './helpers/workspace-fixture.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function layout(prefix: string): Promise<RepositoryLayout> {
  const value = await createRepositoryLayout(prefix, { durability: 'real' });
  cleanups.push(value.cleanup);
  return value;
}

function expectChestnutIdentities(repositoryDir: string): void {
  const commits = git(repositoryDir, 'rev-list', '--all').split('\n').filter(Boolean);
  expect(commits.length).toBeGreaterThan(0);
  const expected = [
    VERSION_GIT_IDENTITY.GIT_AUTHOR_NAME,
    VERSION_GIT_IDENTITY.GIT_AUTHOR_EMAIL,
    VERSION_GIT_IDENTITY.GIT_COMMITTER_NAME,
    VERSION_GIT_IDENTITY.GIT_COMMITTER_EMAIL,
  ].join('|');
  for (const commit of commits) {
    expect(git(repositoryDir, 'show', '-s', '--format=%an|%ae|%cn|%ce', commit)).toBe(expected);
  }
}

describe('VS-BACKEND-WRITES: real Git execution policy', () => {
  it('G: host/local identity and durability preferences cannot pollute commits or write argv', async () => {
    const f = await layout('version-suite-write-policy-');
    const home = path.join(f.root, 'home');
    fsSync.mkdirSync(home);
    fsSync.writeFileSync(path.join(home, '.gitconfig'), [
      '[user]', 'name = host-user', 'email = host@example.invalid',
      '[core]', 'fsync = none', 'fsyncMethod = writeout-only', '',
    ].join('\n'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('GIT_AUTHOR_NAME', 'host-environment-author');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'host-environment-author@example.invalid');
    vi.stubEnv('GIT_COMMITTER_NAME', 'host-environment-committer');
    vi.stubEnv('GIT_COMMITTER_EMAIL', 'host-environment-committer@example.invalid');

    const trace = traceGit();
    const { store } = await openRepository(f, {
      openMode: 'create-if-absent',
      exec: trace.execute,
    });
    for (const [key, value] of [
      ['user.name', 'local-user'],
      ['user.email', 'local@example.invalid'],
      ['core.fsync', 'none'],
      ['core.fsyncMethod', 'writeout-only'],
    ]) {
      git(f.repositoryDir, 'config', '--local', key, value);
    }
    const storedConfig = fsSync.readFileSync(path.join(f.repositoryDir, '.git', 'config'));

    await publishFiles(store, 'write-policy', 'skills/a', {
      'skills/a/SKILL.md': 'real write\n',
    }, null);

    const writes = trace.calls.map(call => call.args).filter(args =>
      ['init', 'hash-object', 'mktree', 'write-tree', 'commit-tree', 'update-ref', 'read-tree',
        'update-index', 'checkout-index'].some(verb => args.includes(verb))
      || (args.includes('config') && !args.includes('--get') && !args.includes('--get-regexp'))
      || (args.includes('symbolic-ref') && args.includes('refs/version/published')));
    expect(writes.length).toBeGreaterThan(0);
    expect(VERSION_GIT_SYNC_ARGS).toEqual(['-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync']);
    for (const args of writes) {
      expect(args).toContain('core.fsync=all');
      expect(args).toContain('core.fsyncMethod=fsync');
      for (const syncArg of VERSION_GIT_SYNC_ARGS) expect(args).toContain(syncArg);
    }
    expectChestnutIdentities(f.repositoryDir);
    expect(fsSync.readFileSync(path.join(f.repositoryDir, '.git', 'config'))).toEqual(storedConfig);
  });

  it('G: format-1 import preserves history without rewriting the four stored preferences', async () => {
    const f = await layout('version-suite-format1-preferences-');
    const initial = await openRepository(f, { openMode: 'create-if-absent' });
    const published = await publishFiles(initial.store, 'format1-policy', 'skills/a', {
      'skills/a/SKILL.md': 'legacy-compatible\n',
    }, null);
    convertOperationsToLegacyFixture(f.repositoryDir);
    for (const [key, value] of [
      ['user.name', 'other'],
      ['user.email', 'other@example.invalid'],
      ['core.fsync', 'none'],
      ['core.fsyncMethod', 'writeout-only'],
    ]) {
      git(f.repositoryDir, 'config', '--local', key, value);
    }
    const storedConfig = fsSync.readFileSync(path.join(f.repositoryDir, '.git', 'config'));
    const trace = traceGit();

    const reopened = await openRepository(f, { exec: trace.execute });
    expect(await reopened.store.readPublished()).toBe(published.version);
    expect(await reopened.store.inspectOperation('format1-policy-save')).toMatchObject({
      kind: 'save', status: 'completed', version: published.candidate,
    });
    expect(await reopened.store.inspectOperation('format1-policy-publish')).toMatchObject({
      kind: 'publish', status: 'completed', result: { kind: 'published', version: published.version },
    });
    expect(trace.calls.filter(call =>
      call.args.includes('config') && !call.args.includes('--get') && !call.args.includes('--get-regexp')),
    ).toEqual([]);
    expect(fsSync.readFileSync(path.join(f.repositoryDir, '.git', 'config'))).toEqual(storedConfig);
    expectChestnutIdentities(f.repositoryDir);
  });

  it('D: a non-durable completed save receipt is loud and retains the real committed version', async () => {
    const f = await layout('version-suite-save-durability-');
    const { store } = await openRepository(f, { openMode: 'create-if-absent' });
    const base = await store.readPublished();
    const workspace = await store.begin({ operationId: 'receipt-begin', base });
    writeFiles(workspace.path, { 'skills/a/SKILL.md': 'committed before receipt fsync\n' });
    const durabilityError = Object.assign(new Error('injected operation directory fsync failure'), { code: 'EIO' });
    const originalSync = f.fs.syncSync.bind(f.fs);
    let hits = 0;
    const syncSpy = vi.spyOn(f.fs, 'syncSync').mockImplementation((relative: string) => {
      if (path.dirname(relative).endsWith(`${path.sep}operations`)) {
        const revision = f.fs.readSync(relative).trim();
        const raw = git(
          f.repositoryDir,
          '--git-dir', f.fs.resolve('.git'),
          'cat-file', 'blob', `${revision}:record.json`,
        );
        const record = JSON.parse(raw) as { kind?: string; data?: { status?: string } };
        if (record.kind === 'save' && record.data?.status === 'completed') {
          hits++;
          throw durabilityError;
        }
      }
      originalSync(relative);
    });

    const error = await store.save({
      workspaceId: workspace.id,
      operationId: 'receipt-save',
      message: 'receipt durability check',
    }).catch((caught: unknown) => caught);
    syncSpy.mockRestore();
    expect(hits).toBe(1);
    const fact = await store.inspectOperation('receipt-save');
    expect(fact).toMatchObject({ kind: 'save', status: 'completed' });
    if (fact.kind !== 'save' || fact.status !== 'completed' || fact.version === null) {
      throw new Error('completed save fact required');
    }
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'persistence_unconfirmed',
      cause: durabilityError,
      context: {
        stage: 'save_receipt',
        operationId: 'receipt-save',
        commit: { kind: 'applied', version: fact.version },
      },
    });
  });
});
