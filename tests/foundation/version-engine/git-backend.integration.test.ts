import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  inspectVersionStore,
  openReadonlyVersionEngine,
  openVersionEngine,
  VersionEngineError,
  type TreeId,
} from '../../../src/foundation/version-engine/index.js';
import { __setGitExecInterceptorForTest } from '../../../src/foundation/version-engine/git-backend/exec.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { registerVersionEngineContractSuite } from './contract.suite.js';

registerVersionEngineContractSuite('L1 Git VersionEngine', () => ({
  inspectVersionStore,
  openVersionEngine,
  openReadonlyVersionEngine,
  seedIncompleteStore: async (storeDir: string, fsApi: FileSystem) => {
    await fsApi.ensureDir(storeDir);
    await fsApi.writeAtomic(
      path.join(storeDir, '.version-engine.json'),
      `${JSON.stringify({ formatVersion: 1, engine: 'git', status: 'initializing' })}\n`,
    );
  },
}));

function fixtureGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function runFixtureGit(args: readonly string[], options?: { input?: string; cwd?: string }): string {
  return execFileSync('git', [...args], {
    encoding: 'utf8',
    input: options?.input,
    cwd: options?.cwd,
    env: fixtureGitEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function findBareRepoDir(storeDir: string): string {
  for (const name of fs.readdirSync(storeDir)) {
    const candidate = path.join(storeDir, name);
    if (!fs.statSync(candidate).isDirectory()) continue;
    if (fs.existsSync(path.join(candidate, 'HEAD')) && fs.existsSync(path.join(candidate, 'objects'))) {
      return candidate;
    }
  }
  throw new Error(`Bare repository directory not found inside ${storeDir}`);
}

async function expectEngineFailure(
  run: () => Promise<unknown>,
): Promise<VersionEngineError> {
  let caught: unknown;
  try {
    await run();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VersionEngineError);
  return caught as VersionEngineError;
}

describe('L1 Git VersionEngine physical integration closure', () => {
  const rootsToClean: string[] = [];

  const makeRoot = async (): Promise<string> => {
    const root = await createTrackedTempDir('ve-git-phys-');
    rootsToClean.push(root);
    return root;
  };

  afterEach(async () => {
    __setGitExecInterceptorForTest(null);
    while (rootsToClean.length > 0) {
      await cleanupTempDir(rootsToClean.pop()!);
    }
  });

  it('inspectVersionStore never penetrates an enclosing parent git repository', async () => {
    const outer = await makeRoot();
    runFixtureGit(['init', '-q', outer]);
    expect(fs.existsSync(path.join(outer, '.git'))).toBe(true);

    const storeDir = path.join(outer, 'nested-store');
    fs.mkdirSync(storeDir);
    const fsApi = new NodeFileSystem({ baseDir: outer });
    expect(await inspectVersionStore({ storeDir, fs: fsApi })).toEqual({ kind: 'absent' });
    expect(fs.readdirSync(storeDir)).toEqual([]);

    const innerOpen = await openVersionEngine({ storeDir, fs: fsApi, mode: 'existing' }).then(
      () => 'unexpected-open',
      (err: unknown) => (err instanceof VersionEngineError ? err.kind : 'wrong-error'),
    );
    expect(innerOpen).toBe('store_absent');
  });

  it('real ref lock files produce busy results and clean retries succeed', async () => {
    const root = await makeRoot();
    const storeDir = path.join(root, 'store');
    const fsApi = new NodeFileSystem({ baseDir: root });
    const engine = await openVersionEngine({ storeDir, fs: fsApi, mode: 'create-if-absent' });
    nodeFsWriteTreeFixture(root);
    const tree = await engine.captureDirectory({ sourceDir: path.join(root, 'src') });

    const v1 = await engine.appendVersion({ expected: null, tree, summary: 'v1' });
    if (v1.kind !== 'applied') throw new Error('expected v1 applied');
    const slot1 = await engine.compareAndSwapSlot({
      slot: 'locked-slot',
      expectedRevision: null,
      nextPayload: new Uint8Array([1]),
    });
    if (slot1.kind !== 'applied') throw new Error('expected initial slot applied');

    const repoDir = findBareRepoDir(storeDir);

    // 1) Head ref lock -> appendVersion returns busy (not mismatch, not thrown).
    const headLockPath = path.join(repoDir, 'refs', 've', 'head.lock');
    fs.writeFileSync(headLockPath, 'busy-holder', { flag: 'wx' });
    try {
      const blockedAppend = await engine.appendVersion({ expected: v1.version.id, tree, summary: 'blocked' });
      expect(blockedAppend).toEqual({ kind: 'busy' });
    } finally {
      fs.rmSync(headLockPath, { force: true });
    }

    const retryAppend = await engine.appendVersion({ expected: v1.version.id, tree, summary: 'after-unlock' });
    expect(retryAppend.kind).toBe('applied');

    // 2) Slot ref lock -> compareAndSwapSlot returns busy and slot unchanged.
    const slotsDir = path.join(repoDir, 'refs', 've', 'slots');
    const looseSlotNames = fs.readdirSync(slotsDir).filter(n => !n.endsWith('.lock'));
    expect(looseSlotNames.length).toBe(1);
    const slotLockPath = path.join(slotsDir, `${looseSlotNames[0]}.lock`);
    fs.writeFileSync(slotLockPath, 'busy-holder', { flag: 'wx' });
    try {
      const blockedCas = await engine.compareAndSwapSlot({
        slot: 'locked-slot',
        expectedRevision: slot1.revision,
        nextPayload: new Uint8Array([2]),
      });
      expect(blockedCas).toEqual({ kind: 'busy' });
      expect((await engine.readSlot('locked-slot'))?.revision).toBe(slot1.revision);
    } finally {
      fs.rmSync(slotLockPath, { force: true });
    }

    const retryCas = await engine.compareAndSwapSlot({
      slot: 'locked-slot',
      expectedRevision: slot1.revision,
      nextPayload: new Uint8Array([3]),
    });
    expect(retryCas.kind).toBe('applied');
  });

  it('gitlink (mode 160000) entries are rejected with unsupported_entry and not_applied', async () => {
    const root = await makeRoot();
    const storeDir = path.join(root, 'store');
    const fsApi = new NodeFileSystem({ baseDir: root });
    const engine = await openVersionEngine({ storeDir, fs: fsApi, mode: 'create-if-absent' });
    nodeFsWriteTreeFixture(root);
    const tree = await engine.captureDirectory({ sourceDir: path.join(root, 'src') });
    const v1 = await engine.appendVersion({ expected: null, tree, summary: 'v1' });
    if (v1.kind !== 'applied') throw new Error('expected v1 applied');

    const repoDir = findBareRepoDir(storeDir);
    const gitlinkTreeOid = runFixtureGit(
      ['--git-dir', repoDir, 'mktree'],
      { input: `160000 commit ${v1.version.id}\tsubmodule-dir\n` },
    ).trim();

    const matErr = await expectEngineFailure(() =>
      engine.materializeTree({ tree: gitlinkTreeOid as TreeId, destination: path.join(root, 'out') }));
    expect(matErr.kind).toBe('unsupported_entry');
    expect(matErr.outcome).toBe('not_applied');
    expect(fs.existsSync(path.join(root, 'out'))).toBe(false);

    const listErr = await expectEngineFailure(() => engine.listEntries({ tree: gitlinkTreeOid as TreeId }));
    expect(listErr.kind).toBe('unsupported_entry');
  });

  it('retainTrees survive aggressive git gc --prune=now and maintain stays lossless', async () => {
    const root = await makeRoot();
    const storeDir = path.join(root, 'store');
    const fsApi = new NodeFileSystem({ baseDir: root });
    const engine = await openVersionEngine({ storeDir, fs: fsApi, mode: 'create-if-absent' });
    const src = path.join(root, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'published.txt'), 'published-body');
    const publishedTree = await engine.captureDirectory({ sourceDir: src });
    const v1 = await engine.appendVersion({ expected: null, tree: publishedTree, summary: 'v1' });
    if (v1.kind !== 'applied') throw new Error('expected v1 applied');

    // Unpublished tree: captured, retained ONLY via slot retainTrees, never appended to version chain.
    fs.writeFileSync(path.join(src, 'keep-only.bin'), Buffer.from([0, 77, 255, 10, 0]));
    const keepTree = await engine.captureDirectory({ sourceDir: src });
    const slot = await engine.compareAndSwapSlot({
      slot: 'keeper',
      expectedRevision: null,
      nextPayload: new Uint8Array([9, 9]),
      retainTrees: [keepTree],
    });
    if (slot.kind !== 'applied') throw new Error('expected slot applied');

    // Run maintain() and also a real aggressive prune-now gc directly against the engine store.
    expect((await engine.maintain()).kind).toBe('completed');
    const repoDir = findBareRepoDir(storeDir);
    runFixtureGit(['--git-dir', repoDir, '-c', 'core.fsync=all', 'gc', '--prune=now']);

    expect((await engine.readLatest())?.id).toBe(v1.version.id);
    expect((await engine.listVersions()).length).toBe(1);
    const files = await engine.readFiles({ tree: keepTree, paths: ['keep-only.bin', 'published.txt'] });
    expect(Array.from(files.get('keep-only.bin')!)).toEqual([0, 77, 255, 10, 0]);

    const dest = path.join(root, 'materialized-after-gc');
    await engine.materializeTree({ tree: keepTree, destination: dest });
    expect(Array.from(fs.readFileSync(path.join(dest, 'keep-only.bin')))).toEqual([0, 77, 255, 10, 0]);

    // Ref CAS continues to work after packing refs/objects.
    const postGcCas = await engine.compareAndSwapSlot({
      slot: 'keeper',
      expectedRevision: slot.revision,
      nextPayload: new Uint8Array([1, 2, 3]),
      retainTrees: [keepTree],
    });
    expect(postGcCas.kind).toBe('applied');
    expect((await engine.maintain()).kind).toBe('completed');
    expect((await engine.readFiles({ tree: keepTree, paths: ['keep-only.bin'] })).size).toBe(1);
  });

  it('durability fault after ref commit yields durability_unconfirmed with outcome applied and appliedId', async () => {
    const root = await makeRoot();
    const storeDir = path.join(root, 'store');
    const baseFs = new NodeFileSystem({ baseDir: root });
    const engine = await openVersionEngine({ storeDir, fs: baseFs, mode: 'create-if-absent' });
    const src = path.join(root, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'a.txt'), 'v1');
    const t1 = await engine.captureDirectory({ sourceDir: src });
    const v1 = await engine.appendVersion({ expected: null, tree: t1, summary: 'base' });
    if (v1.kind !== 'applied') throw new Error('expected base version applied');

    let armed = false;
    let syncHits = 0;
    const faultFs: FileSystem = new Proxy(baseFs, {
      get(target, prop) {
        if (prop === 'syncSync') {
          return (p: string) => {
            if (armed) {
              syncHits += 1;
              throw new Error('injected durability fsync failure');
            }
            target.syncSync(p);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    const faultEngine = await openVersionEngine({ storeDir, fs: faultFs, mode: 'existing' });

    armed = true;
    let appendErr: VersionEngineError;
    try {
      appendErr = await expectEngineFailure(() => faultEngine.appendVersion({
        expected: v1.version.id,
        tree: t1,
        summary: 'committed-but-fsync-failed',
      }));
    } finally {
      armed = false;
    }
    expect(appendErr.kind).toBe('durability_unconfirmed');
    expect(appendErr.outcome).toBe('applied');
    expect(typeof appendErr.appliedId).toBe('string');
    expect(appendErr.cause).toBeDefined();
    expect(syncHits).toBe(1);

    // Ref was actually advanced (no rollback): a fresh clean handle observes the committed version.
    const cleanCheck = await openVersionEngine({ storeDir, fs: baseFs, mode: 'existing' });
    const observed = await cleanCheck.readLatest();
    expect(observed?.id).toBe(appendErr.appliedId);
    expect(observed?.summary).toBe('committed-but-fsync-failed');

    // Same durability semantics for slot CAS.
    armed = true;
    let slotErr: VersionEngineError;
    try {
      slotErr = await expectEngineFailure(() => faultEngine.compareAndSwapSlot({
        slot: 'durability-slot',
        expectedRevision: null,
        nextPayload: new Uint8Array([4, 5]),
      }));
    } finally {
      armed = false;
    }
    expect(slotErr.kind).toBe('durability_unconfirmed');
    expect(slotErr.outcome).toBe('applied');
    expect(slotErr.appliedId).toBe((await cleanCheck.readSlot('durability-slot'))?.revision);
  });

  it('commit-window interruption yields engine_failure with outcome unknown, original cause, and hit verification', async () => {
    const root = await makeRoot();
    const storeDir = path.join(root, 'store');
    const baseFs = new NodeFileSystem({ baseDir: root });
    const engine = await openVersionEngine({ storeDir, fs: baseFs, mode: 'create-if-absent' });
    const src = path.join(root, 'src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'a.txt'), 'v1');
    const tree = await engine.captureDirectory({ sourceDir: src });
    const v1 = await engine.appendVersion({ expected: null, tree, summary: 'before-interrupt' });
    if (v1.kind !== 'applied') throw new Error('expected v1 applied');

    const injectedError = new Error('injected commit window interruption');
    let hits = 0;
    __setGitExecInterceptorForTest((args) => {
      if (args.includes('update-ref') && args.includes('--stdin')) {
        hits += 1;
        throw injectedError;
      }
    });

    let err: VersionEngineError;
    try {
      err = await expectEngineFailure(() => engine.appendVersion({
        expected: v1.version.id,
        tree,
        summary: 'interrupted-commit',
      }));
    } finally {
      __setGitExecInterceptorForTest(null);
    }

    expect(hits).toBe(1);
    expect(err.kind).toBe('engine_failure');
    expect(err.outcome).toBe('unknown');
    expect(err.cause).toBe(injectedError);

    // Caller reconciliation path: inspecting durable state works normally after interceptor reset.
    expect((await engine.readLatest())?.id).toBe(v1.version.id);
    const after = await engine.appendVersion({ expected: v1.version.id, tree, summary: 'recovered-append' });
    expect(after.kind).toBe('applied');
  });
});

function nodeFsWriteTreeFixture(root: string): void {
  const src = path.join(root, 'src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'seed.txt'), 'seed');
}
