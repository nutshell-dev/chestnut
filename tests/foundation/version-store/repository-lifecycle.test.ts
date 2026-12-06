import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import {
  inspectVersionRepository,
  VersionStoreError,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { convertOperationsToLegacyFixture } from './operation-test-helper.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
const DESCRIPTOR = '.version-store-repository.json';
const LOCK = '.version-store-init.lock';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function treeFact(root: string): string {
  if (!fsSync.existsSync(root)) return '<absent>';
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else {
      lines.push(`f:${rel}:${stat.mtimeMs}:${createHash('sha256').update(fsSync.readFileSync(abs)).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

function descriptor(dir: string): { repositoryId: string; state: string } {
  return JSON.parse(fsSync.readFileSync(path.join(dir, DESCRIPTOR), 'utf8')) as { repositoryId: string; state: string };
}

describe('VersionStore explicit repository lifecycle (Phase 2319 D)', () => {
  let tmpDir: string;
  let repositoryDir: string;
  let workspaceParent: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-repository-lifecycle-');
    repositoryDir = path.join(tmpDir, 'repo');
    workspaceParent = path.join(tmpDir, 'workspaces');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function repoFs(): NodeFileSystem {
    return new NodeFileSystem({ baseDir: repositoryDir });
  }

  async function open(
    openMode: 'existing' | 'create-if-absent' = 'create-if-absent',
    fs: FileSystem = repoFs(),
  ): Promise<VersionStore> {
    return createGitVersionStore({
      repositoryDir, workspaceParent, fs, audit: makeAudit().audit, openMode,
    }, realExec);
  }

  it('existing + absent fails with repository_absent and creates no root, descriptor, lock or Git files', async () => {
    const before = treeFact(tmpDir);
    const error = await open('existing').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect((error as VersionStoreError).kind).toBe('repository_absent');
    expect(treeFact(tmpDir)).toBe(before);
    expect(fsSync.existsSync(repositoryDir)).toBe(false);
  });

  it('foreign Git and unknown descriptors are rejected without adoption or marker writes', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    git(repositoryDir, 'init');
    const foreignBefore = treeFact(repositoryDir);
    const foreignError = await open('create-if-absent').catch((e: unknown) => e);
    expect(foreignError).toMatchObject({ kind: 'repository_incompatible' });
    expect(treeFact(repositoryDir)).toBe(foreignBefore);
    expect(fsSync.existsSync(path.join(repositoryDir, DESCRIPTOR))).toBe(false);

    const unknownDir = path.join(tmpDir, 'unknown');
    fsSync.mkdirSync(unknownDir, { recursive: true });
    fsSync.writeFileSync(path.join(unknownDir, DESCRIPTOR), JSON.stringify({
      schema: 1, repositoryId: 'do-not-change', backend: 'unknown', state: 'ready', storageFormat: 1,
    }));
    const unknownBefore = treeFact(unknownDir);
    const unknownError = await createGitVersionStore({
      repositoryDir: unknownDir,
      workspaceParent,
      fs: new NodeFileSystem({ baseDir: unknownDir }),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, realExec).catch((e: unknown) => e);
    expect(unknownError).toMatchObject({ kind: 'repository_incompatible' });
    expect(treeFact(unknownDir)).toBe(unknownBefore);
  });

  it('ready open bypasses a preplaced init lock and preserves all repository bytes and mtimes', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    await open();
    const identity = descriptor(repositoryDir).repositoryId;
    fsSync.writeFileSync(path.join(repositoryDir, LOCK), 'residual-lock-not-owned');
    const before = treeFact(repositoryDir);
    await open('existing');
    expect(treeFact(repositoryDir)).toBe(before);
    expect(descriptor(repositoryDir).repositoryId).toBe(identity);
    expect(fsSync.readFileSync(path.join(repositoryDir, LOCK), 'utf8')).toBe('residual-lock-not-owned');
  });

  it('non-durable initializing receipt stops before git init; resume syncs and keeps repositoryId', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const inner = repoFs();
    let injected = 0;
    let syncs = 0;
    const flaky = new Proxy(inner, {
      get(target, property) {
        if (property === 'writeAtomic') {
          return async (rel: string, content: string): Promise<AtomicWriteResult> => {
            const result = await target.writeAtomic(rel, content);
            if (rel === DESCRIPTOR && content.includes('"state":"initializing"') && injected++ === 0) {
              return { kind: 'committed_durability_unknown', error: new Error('injected directory fsync unknown') };
            }
            return result;
          };
        }
        if (property === 'syncSync') {
          return (rel: string): void => { syncs++; target.syncSync(rel); };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as FileSystem;

    const first = await open('create-if-absent', flaky).catch((e: unknown) => e);
    expect(first).toMatchObject({ kind: 'persistence_unconfirmed' });
    expect(fsSync.existsSync(path.join(repositoryDir, '.git'))).toBe(false);
    expect(fsSync.existsSync(path.join(repositoryDir, LOCK))).toBe(false);
    const identity = descriptor(repositoryDir).repositoryId;
    expect((await inspectVersionRepository({ repositoryDir, fs: repoFs() })).kind).toBe('incomplete');

    await open('existing', flaky);
    expect(descriptor(repositoryDir)).toMatchObject({ repositoryId: identity, state: 'ready' });
    expect(syncs).toBeGreaterThanOrEqual(2);
    expect(git(repositoryDir, 'config', 'core.fsync')).toBe('all');
    expect(git(repositoryDir, 'config', 'core.fsyncMethod')).toBe('fsync');
  });

  it('non-durable ready receipt stops success; next ready open confirms the same identity without a lock', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const inner = repoFs();
    let readyWrites = 0;
    const flaky = new Proxy(inner, {
      get(target, property) {
        if (property === 'writeAtomic') {
          return async (rel: string, content: string): Promise<AtomicWriteResult> => {
            const result = await target.writeAtomic(rel, content);
            if (rel === DESCRIPTOR && content.includes('"state":"ready"') && readyWrites++ === 0) {
              return { kind: 'committed_platform_limited', error: Object.assign(new Error('limited'), { code: 'EINVAL' }) };
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as FileSystem;
    const first = await open('create-if-absent', flaky).catch((e: unknown) => e);
    expect(first).toMatchObject({ kind: 'persistence_unconfirmed' });
    const identity = descriptor(repositoryDir).repositoryId;
    fsSync.writeFileSync(path.join(repositoryDir, LOCK), 'ready-fast-path-must-ignore');

    await open('existing');
    expect(descriptor(repositoryDir).repositoryId).toBe(identity);
    expect(fsSync.readFileSync(path.join(repositoryDir, LOCK), 'utf8')).toBe('ready-fast-path-must-ignore');
  });

  it('legacy adoption preserves published version, candidate refs, records and unsaved workspace bytes', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const original = await open();
    const published = await original.readPublished();
    const workspace = await original.begin({ operationId: 'legacy-begin', base: published });
    fsSync.writeFileSync(path.join(workspace.path, 'candidate.txt'), 'candidate bytes\n');
    const candidate = await original.save({
      workspaceId: workspace.id, operationId: 'legacy-save', message: 'legacy candidate',
    });
    fsSync.writeFileSync(path.join(workspace.path, 'unsaved.txt'), 'unsaved workspace bytes\n');
    fsSync.writeFileSync(path.join(repositoryDir, 'live.txt'), 'legacy live tree\n');
    const branch = `refs/version/workspaces/${workspace.id}`;
    expect(git(repositoryDir, 'rev-parse', branch)).toBe(candidate);
    convertOperationsToLegacyFixture(repositoryDir);
    fsSync.rmSync(path.join(repositoryDir, DESCRIPTOR));

    expect(await inspectVersionRepository({ repositoryDir, fs: repoFs() })).toEqual({
      kind: 'incomplete', evidence: ['legacy-adoption-required'],
    });
    await open('existing');
    const identity = descriptor(repositoryDir).repositoryId;
    expect(await original.readPublished()).toBe(published);
    expect(git(repositoryDir, 'rev-parse', branch)).toBe(candidate);
    expect(git(repositoryDir, 'cat-file', '-t', candidate)).toBe('commit');
    expect(fsSync.readFileSync(path.join(workspace.path, 'unsaved.txt'), 'utf8')).toBe('unsaved workspace bytes\n');
    expect(fsSync.readFileSync(path.join(repositoryDir, 'live.txt'), 'utf8')).toBe('legacy live tree\n');
    expect(fsSync.existsSync(path.join(repositoryDir, '.git', 'version-store', 'workspaces', `${workspace.id}.json`))).toBe(true);

    await open('existing');
    expect(descriptor(repositoryDir).repositoryId).toBe(identity);
  });
});
