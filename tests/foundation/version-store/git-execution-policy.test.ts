import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { convertOperationsToLegacyFixture, versionGit } from './operation-test-helper.js';

const IDENTITY = 'chestnut|chestnut@local|chestnut|chestnut@local';
const DESCRIPTOR = '.version-store-repository.json';

describe('Phase 2325 Git execution policy', () => {
  let root: string;
  let repositoryDir: string;
  beforeEach(async () => {
    root = await createTrackedTempDir('version-execution-policy-');
    repositoryDir = path.join(root, 'repo');
    fsSync.mkdirSync(repositoryDir);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await cleanupTempDir(root);
  });
  function options() {
    return {
      repositoryDir,
      workspaceParent: path.join(root, 'workspaces'),
      fs: new NodeFileSystem({ baseDir: repositoryDir }),
      audit: makeAudit().audit,
    };
  }
  function hostileIdentity(source: 'host' | 'local'): void {
    if (source === 'host') {
      const home = path.join(root, 'home');
      fsSync.mkdirSync(home);
      fsSync.writeFileSync(path.join(home, '.gitconfig'),
        '[author]\n name=host-author\n email=host-author@example.invalid\n' +
        '[committer]\n name=host-committer\n email=host-committer@example.invalid\n');
      vi.stubEnv('HOME', home);
      return;
    }
    for (const [key, value] of [
      ['author.name', 'local-author'], ['author.email', 'local-author@example.invalid'],
      ['committer.name', 'local-committer'], ['committer.email', 'local-committer@example.invalid'],
    ]) versionGit(repositoryDir, 'config', '--local', key, value);
  }
  function expectAllCommitIdentities(): void {
    const commits = versionGit(repositoryDir, 'rev-list', '--all').split('\n').filter(Boolean);
    expect(commits.length).toBeGreaterThan(0);
    for (const oid of commits) {
      expect(versionGit(repositoryDir, 'show', '-s', '--format=%an|%ae|%cn|%ce', oid)).toBe(IDENTITY);
    }
    expect(versionGit(repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/operations/'))
      .toContain('refs/version/operations/');
  }
  async function publishOne(store: Awaited<ReturnType<typeof createGitVersionStore>>, tag: string) {
    const base = await store.readPublished();
    const workspace = await store.begin({ operationId: `${tag}-begin`, base });
    fsSync.mkdirSync(path.join(workspace.path, 'docs'), { recursive: true });
    fsSync.writeFileSync(path.join(workspace.path, 'docs', 'item'), tag);
    const candidate = await store.save({ workspaceId: workspace.id, operationId: `${tag}-save`, message: tag });
    const result = await store.publish({ operationId: `${tag}-publish`, candidate, prefix: 'docs',
      expectedPathRevision: await store.pathRevision(base, 'docs'), metadata: tag });
    expect(result.kind).toBe('published');
    return { workspace, candidate, result };
  }
  it.each(['host', 'local'] as const)('B: %s identity cannot change initial/content/journal commits', async source => {
    if (source === 'host') hostileIdentity(source);
    const store = await createGitVersionStore({ ...options(), openMode: 'create-if-absent' }, realExec);
    if (source === 'local') hostileIdentity(source);
    const config = fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'));
    const saved = await publishOne(store, source);
    const reopened = await createGitVersionStore({ ...options(), openMode: 'existing' }, realExec);
    expect(await reopened.save({ workspaceId: saved.workspace.id, operationId: `${source}-save`, message: source }))
      .toBe(saved.candidate);
    expect(await reopened.inspectOperation(`${source}-publish`)).toEqual(await store.inspectOperation(`${source}-publish`));
    expectAllCommitIdentities();
    expect(fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'))).toEqual(config);
  });
  it('B: initialization resumes with explicit identity and the original repositoryId', async () => {
    hostileIdentity('host');
    fsSync.writeFileSync(path.join(repositoryDir, DESCRIPTOR), JSON.stringify({
      schema: 1, repositoryId: 'resume-policy-id', backend: 'git', state: 'initializing', storageFormat: 1,
    }));
    const store = await createGitVersionStore({ ...options(), openMode: 'existing' }, realExec);
    await publishOne(store, 'resume');
    expect(JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8')))
      .toMatchObject({ repositoryId: 'resume-policy-id', state: 'ready', storageFormat: 2 });
    expectAllCommitIdentities();
  });
  it.each([false, true])('B: legacy adoption=%s preserves history and fixes imported journal identities', async adopt => {
    const store = await createGitVersionStore({ ...options(), openMode: 'create-if-absent' }, realExec);
    const saved = await publishOne(store, 'import');
    convertOperationsToLegacyFixture(repositoryDir);
    if (adopt) fsSync.unlinkSync(path.join(repositoryDir, DESCRIPTOR));
    hostileIdentity('local');
    const reopened = await createGitVersionStore({ ...options(), openMode: 'existing' }, realExec);
    expect(await reopened.readPublished()).toBe(saved.result.kind === 'published' ? saved.result.version : undefined);
    expect(await reopened.inspectOperation('import-save')).toMatchObject({ kind: 'save', status: 'completed' });
    expectAllCommitIdentities();
  });
  it('C: actual writes keep all/fsync after open even when stored preferences change', async () => {
    const calls: string[][] = [];
    const effective: string[] = [];
    const execute: typeof realExec = async (file, args, executionOptions) => {
      if (file === 'git') {
        calls.push([...args]);
        const at = args.indexOf('commit-tree');
        if (at >= 0) {
          for (const key of ['core.fsync', 'core.fsyncMethod']) {
            const value = await realExec('git', [...args.slice(0, at), 'config', '--get', key],
              { ...executionOptions, stdin: undefined });
            effective.push(value.stdout.trim());
          }
        }
      }
      return realExec(file, args, executionOptions);
    };
    const store = await createGitVersionStore({ ...options(), openMode: 'create-if-absent' }, execute);
    versionGit(repositoryDir, 'config', '--local', 'core.fsync', 'none');
    versionGit(repositoryDir, 'config', '--local', 'core.fsyncMethod', 'writeout-only');
    const config = fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'));
    await publishOne(store, 'sync');
    const writes = calls.filter(args =>
      ['init', 'hash-object', 'mktree', 'write-tree', 'commit-tree', 'update-ref', 'read-tree', 'update-index', 'checkout-index']
        .some(verb => args.includes(verb)) ||
      (args.includes('config') && !args.includes('--get') && !args.includes('--get-regexp')) ||
      (args.includes('symbolic-ref') && args.includes('refs/version/published')));
    expect(writes.length).toBeGreaterThan(0);
    for (const args of writes) {
      expect(args).toContain('core.fsync=all');
      expect(args).toContain('core.fsyncMethod=fsync');
    }
    expect(effective.length).toBeGreaterThan(0);
    for (let index = 0; index < effective.length; index += 2) {
      expect(effective.slice(index, index + 2)).toEqual(['all', 'fsync']);
    }
    expect(fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'))).toEqual(config);
    expectAllCommitIdentities();
  });
  it('D: format-1 upgrade does not require or rewrite four stored preferences', async () => {
    const store = await createGitVersionStore({ ...options(), openMode: 'create-if-absent' }, realExec);
    const saved = await publishOne(store, 'preferences');
    convertOperationsToLegacyFixture(repositoryDir);
    for (const [key, value] of [['user.name', 'other'], ['user.email', 'other@example.invalid'],
      ['core.fsync', 'none'], ['core.fsyncMethod', 'writeout-only']]) {
      versionGit(repositoryDir, 'config', '--local', key, value);
    }
    const config = fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'));
    const reopened = await createGitVersionStore({ ...options(), openMode: 'existing' }, realExec);
    expect(await reopened.readPublished()).toBe(saved.result.kind === 'published' ? saved.result.version : undefined);
    expect(await reopened.inspectOperation('preferences-save')).toMatchObject({ kind: 'save', status: 'completed' });
    expect(fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'))).toEqual(config);
    expectAllCommitIdentities();
  });
  it('E: format-1 upgrade without marker preserves history and makes zero config calls', async () => {
    const store = await createGitVersionStore({ ...options(), openMode: 'create-if-absent' }, realExec);
    const saved = await publishOne(store, 'no-marker');
    convertOperationsToLegacyFixture(repositoryDir);
    versionGit(repositoryDir, 'config', '--local', '--unset', 'chestnut.versionstore');
    const config = fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'));
    const descriptor = JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8'));
    const calls: string[][] = [];
    const execute: typeof realExec = async (file, args, executionOptions) => {
      calls.push([...args]); return realExec(file, args, executionOptions);
    };
    const reopened = await createGitVersionStore({ ...options(), openMode: 'existing' }, execute);
    expect(calls.filter(args => args.includes('config'))).toEqual([]);
    expect(fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'))).toEqual(config);
    expect(JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8')))
      .toMatchObject({ repositoryId: descriptor.repositoryId, state: 'ready', storageFormat: 2 });
    expect(await reopened.readPublished()).toBe(saved.result.kind === 'published' ? saved.result.version : undefined);
    expect(await reopened.inspectOperation('no-marker-publish')).toMatchObject({ kind: 'publish', status: 'completed' });
    expectAllCommitIdentities();
  });
});
