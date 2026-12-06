import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import {
  inspectVersionRepository,
  VersionStoreError,
} from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
const DESCRIPTOR = '.version-store-repository.json';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

/** Bytes + mtime + directory entries: observation must not even take an optional lock. */
function treeFact(root: string): string {
  if (!fsSync.existsSync(root)) return '<absent>';
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else if (stat.isSymbolicLink()) {
      lines.push(`l:${rel}:${stat.mtimeMs}:${fsSync.readlinkSync(abs)}`);
    } else {
      const bytes = fsSync.readFileSync(abs);
      lines.push(`f:${rel}:${stat.mtimeMs}:${createHash('sha256').update(bytes).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

describe('VersionStore neutral repository inspection (Phase 2319 D)', () => {
  let tmpDir: string;
  let repositoryDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-repository-inspection-');
    repositoryDir = path.join(tmpDir, 'repo');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function repoFs(dir = repositoryDir): NodeFileSystem {
    return new NodeFileSystem({ baseDir: dir });
  }

  async function makeReady(): Promise<void> {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    await createGitVersionStore({
      repositoryDir,
      workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, realExec);
  }

  it('absent observation is zero-write and does not create the repository root', async () => {
    const before = treeFact(tmpDir);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() }))
      .resolves.toEqual({ kind: 'absent' });
    expect(treeFact(tmpDir)).toBe(before);
    expect(fsSync.existsSync(repositoryDir)).toBe(false);
  });

  it('ready observation validates real backend facts and leaves bytes/mtime/listing unchanged', async () => {
    await makeReady();
    fsSync.writeFileSync(path.join(repositoryDir, 'payload.txt'), 'ordinary content\n');
    const before = treeFact(repositoryDir);
    const result = await inspectVersionRepository({ repositoryDir, fs: repoFs() });
    expect(result.kind).toBe('ready');
    if (result.kind === 'ready') expect(result.repositoryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('initializing descriptor and residual lock are incomplete, never absent or repaired', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    fsSync.writeFileSync(path.join(repositoryDir, DESCRIPTOR), JSON.stringify({
      schema: 1, repositoryId: 'stable-id', backend: 'git', state: 'initializing', storageFormat: 1,
    }));
    fsSync.writeFileSync(path.join(repositoryDir, '.version-store-init.lock'), '4242');
    const before = treeFact(repositoryDir);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() }))
      .resolves.toEqual({
        kind: 'incomplete',
        evidence: ['initializing-repository-descriptor', 'initialization-lock-present'],
      });
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('legacy adoption requires the complete old marker/HEAD/published facts', async () => {
    await makeReady();
    fsSync.rmSync(path.join(repositoryDir, DESCRIPTOR));
    const before = treeFact(repositoryDir);
    const result = await inspectVersionRepository({ repositoryDir, fs: repoFs() });
    expect(result).toEqual({ kind: 'incomplete', evidence: ['legacy-adoption-required'] });
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('foreign ordinary Git and external .git pointers are incompatible and byte-for-byte preserved', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    git(repositoryDir, 'init');
    fsSync.writeFileSync(path.join(repositoryDir, 'ordinary.txt'), 'not a version store\n');
    const foreignBefore = treeFact(repositoryDir);
    const foreign = await inspectVersionRepository({ repositoryDir, fs: repoFs() });
    expect(foreign.kind).toBe('incompatible');
    expect(treeFact(repositoryDir)).toBe(foreignBefore);
    expect(fsSync.existsSync(path.join(repositoryDir, '.git', 'config'))).toBe(true);
    expect(fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'), 'utf8'))
      .not.toContain('chestnut.versionstore');

    const pointerDir = path.join(tmpDir, 'pointer');
    fsSync.mkdirSync(pointerDir, { recursive: true });
    fsSync.writeFileSync(path.join(pointerDir, '.git'), `gitdir: ${path.join(repositoryDir, '.git')}\n`);
    const pointerBefore = treeFact(tmpDir);
    const pointer = await inspectVersionRepository({ repositoryDir: pointerDir, fs: repoFs(pointerDir) });
    expect(pointer.kind).toBe('incompatible');
    expect(treeFact(tmpDir)).toBe(pointerBefore);
  });

  it('unknown schema/backend/storageFormat and malformed owner metadata refuse observation writes', async () => {
    for (const [name, descriptor] of [
      ['schema', { schema: 2, repositoryId: 'x', backend: 'git', state: 'ready', storageFormat: 1 }],
      ['backend', { schema: 1, repositoryId: 'x', backend: 'other', state: 'ready', storageFormat: 1 }],
      ['format', { schema: 1, repositoryId: 'x', backend: 'git', state: 'ready', storageFormat: 3 }],
    ] as const) {
      const dir = path.join(tmpDir, name);
      fsSync.mkdirSync(dir, { recursive: true });
      fsSync.writeFileSync(path.join(dir, DESCRIPTOR), JSON.stringify(descriptor));
      const before = treeFact(dir);
      const result = await inspectVersionRepository({ repositoryDir: dir, fs: repoFs(dir) });
      expect(result.kind).toBe('incompatible');
      expect(treeFact(dir)).toBe(before);
    }
  });

  it('coordinate mismatch is incompatible and read failures stay observation_failed', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const other = path.join(tmpDir, 'other');
    const mismatch = await inspectVersionRepository({ repositoryDir, fs: repoFs(other) });
    expect(mismatch.kind).toBe('incompatible');

    fsSync.mkdirSync(path.join(repositoryDir, DESCRIPTOR));
    const before = treeFact(repositoryDir);
    const error = await inspectVersionRepository({ repositoryDir, fs: repoFs() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect((error as VersionStoreError).kind).toBe('observation_failed');
    expect(treeFact(repositoryDir)).toBe(before);
  });
});
