import { afterEach, describe, expect, it } from 'vitest';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  VersionEngineError,
  type InspectVersionStoreInput,
  type OpenReadonlyVersionEngineInput,
  type OpenVersionEngineInput,
  type ReadonlyVersionEngine,
  type SlotRecord,
  type StoreInspection,
  type TreeId,
  type VersionEngine,
  type VersionEngineDiagnostic,
  type VersionEngineErrorKind,
  type VersionId,
} from '../../../src/foundation/version-engine/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

export interface VersionEngineContractHarness {
  readonly inspectVersionStore: (input: InspectVersionStoreInput) => Promise<StoreInspection>;
  readonly openVersionEngine: (input: OpenVersionEngineInput) => Promise<VersionEngine>;
  readonly openReadonlyVersionEngine: (input: OpenReadonlyVersionEngineInput) => Promise<ReadonlyVersionEngine>;
  readonly seedIncompleteStore: (storeDir: string, fs: FileSystem) => Promise<void>;
  readonly emitTestDiagnostic?: (storeDir: string, diag: VersionEngineDiagnostic) => void;
}

interface Fixture {
  readonly root: string;
  readonly storeDir: string;
  readonly sourceDir: string;
  readonly destDir: string;
  readonly fs: FileSystem;
}

async function expectEngineError(
  run: () => Promise<unknown>,
  kind: VersionEngineErrorKind,
  outcome: 'not_applied' | 'applied' | 'unknown' = 'not_applied',
): Promise<VersionEngineError> {
  let caught: unknown;
  try {
    await run();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(VersionEngineError);
  const err = caught as VersionEngineError;
  expect(err.kind).toBe(kind);
  expect(err.outcome).toBe(outcome);
  return err;
}

export function registerVersionEngineContractSuite(
  name: string,
  createHarness: () => VersionEngineContractHarness | Promise<VersionEngineContractHarness>,
): void {
  describe(name, () => {
    const rootsToClean: string[] = [];
    let harness: VersionEngineContractHarness;
    let fixture: Fixture;

    const setupFixture = async (): Promise<Fixture> => {
      const root = await createTrackedTempDir('ve-contract-');
      rootsToClean.push(root);
      return {
        root,
        storeDir: path.join(root, 'store'),
        sourceDir: path.join(root, 'source'),
        destDir: path.join(root, 'destination'),
        fs: new NodeFileSystem({ baseDir: root }),
      };
    };

    afterEach(async () => {
      while (rootsToClean.length > 0) {
        const dir = rootsToClean.pop()!;
        await cleanupTempDir(dir);
      }
    });

    const prepare = async (): Promise<Fixture> => {
      harness = await createHarness();
      fixture = await setupFixture();
      return fixture;
    };

    // ------------------------------------------------------------------
    // 1. Store Inspect & Open
    // ------------------------------------------------------------------

    it('inspect is strictly zero-write and distinguishes absent / incompatible / incomplete / ready', async () => {
      const f = await prepare();
      const absentStore = path.join(f.root, 'never-created');
      expect(await harness.inspectVersionStore({ storeDir: absentStore, fs: f.fs })).toEqual({ kind: 'absent' });
      expect(nodeFs.existsSync(absentStore)).toBe(false);

      // Unrelated non-empty directory -> incompatible, with zero modification.
      const unrelated = path.join(f.root, 'unrelated-dir');
      nodeFs.mkdirSync(unrelated);
      nodeFs.writeFileSync(path.join(unrelated, 'keep.txt'), 'untouched');
      const beforeEntries = nodeFs.readdirSync(unrelated).sort();
      const inspIncompat = await harness.inspectVersionStore({ storeDir: unrelated, fs: f.fs });
      expect(inspIncompat.kind).toBe('incompatible');
      expect(nodeFs.readdirSync(unrelated).sort()).toEqual(beforeEntries);
      expect(nodeFs.readFileSync(path.join(unrelated, 'keep.txt'), 'utf8')).toBe('untouched');

      await harness.seedIncompleteStore(f.storeDir, f.fs);
      const inspIncomplete = await harness.inspectVersionStore({ storeDir: f.storeDir, fs: f.fs });
      expect(inspIncomplete.kind).toBe('incomplete');

      const store = await harness.openVersionEngine({
        storeDir: path.join(f.root, 'fresh-store'),
        fs: f.fs,
        mode: 'create-if-absent',
      });
      expect(store).toBeDefined();
      const freshStoreDir = path.join(f.root, 'fresh-store');
      expect(await harness.inspectVersionStore({ storeDir: freshStoreDir, fs: f.fs })).toEqual({ kind: 'ready' });
      // Re-opening an existing ready store is idempotent.
      await harness.openVersionEngine({ storeDir: freshStoreDir, fs: f.fs, mode: 'existing' });
      expect(await harness.inspectVersionStore({ storeDir: freshStoreDir, fs: f.fs })).toEqual({ kind: 'ready' });
    });

    it('open enforces existing/create-if-absent modes with typed not_applied store errors', async () => {
      const f = await prepare();
      const missingDir = path.join(f.root, 'missing-store');
      await expectEngineError(
        () => harness.openVersionEngine({ storeDir: missingDir, fs: f.fs, mode: 'existing' }),
        'store_absent',
      );
      expect(nodeFs.existsSync(missingDir)).toBe(false);

      await harness.seedIncompleteStore(f.storeDir, f.fs);
      await expectEngineError(
        () => harness.openVersionEngine({ storeDir: f.storeDir, fs: f.fs, mode: 'existing' }),
        'store_incomplete',
      );

      const unrelated = path.join(f.root, 'incompat-store');
      nodeFs.mkdirSync(unrelated);
      nodeFs.writeFileSync(path.join(unrelated, 'other.txt'), 'x');
      await expectEngineError(
        () => harness.openVersionEngine({ storeDir: unrelated, fs: f.fs, mode: 'create-if-absent' }),
        'store_incompatible',
      );
    });

    it('openReadonlyVersionEngine has zero runtime write methods and reads committed state', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(f.sourceDir, { recursive: true });
      nodeFs.writeFileSync(path.join(f.sourceDir, 'v.txt'), 'v1');
      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });
      const appended = await store.appendVersion({ expected: null, tree, summary: 'initial' });
      expect(appended.kind).toBe('applied');

      const ro = await harness.openReadonlyVersionEngine({ storeDir: f.storeDir, fs: f.fs });
      expect('captureDirectory' in ro).toBe(false);
      expect('appendVersion' in ro).toBe(false);
      expect('compareAndSwapSlot' in ro).toBe(false);
      expect('maintain' in ro).toBe(false);
      expect((await ro.readLatest())?.summary).toBe('initial');

      await expectEngineError(
        () => harness.openReadonlyVersionEngine({
          storeDir: path.join(f.root, 'no-such-store'),
          fs: f.fs,
        }),
        'store_absent',
      );
    });

    // ------------------------------------------------------------------
    // 2. Directory Snapshot Fidelity & Safety
    // ------------------------------------------------------------------

    it('captureDirectory is content-deterministic, handles empty dirs, and diffTrees is exact', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      const emptyDir = path.join(f.root, 'empty-src');
      nodeFs.mkdirSync(emptyDir);
      const emptyCaptured = await store.captureDirectory({ sourceDir: emptyDir });
      expect(emptyCaptured).toBe(store.emptyTree);

      nodeFs.mkdirSync(path.join(f.sourceDir, 'sub'), { recursive: true });
      nodeFs.writeFileSync(path.join(f.sourceDir, 'a.txt'), 'one');
      nodeFs.writeFileSync(path.join(f.sourceDir, 'sub', 'b.txt'), 'two');
      const t1 = await store.captureDirectory({ sourceDir: f.sourceDir });
      const t1Again = await store.captureDirectory({ sourceDir: f.sourceDir });
      expect(t1).toBe(t1Again);

      nodeFs.writeFileSync(path.join(f.sourceDir, 'a.txt'), 'one-changed');
      nodeFs.rmSync(path.join(f.sourceDir, 'sub', 'b.txt'));
      nodeFs.writeFileSync(path.join(f.sourceDir, 'c.txt'), 'three');
      const t2 = await store.captureDirectory({ sourceDir: f.sourceDir });
      expect(t2).not.toBe(t1);

      const diff = await store.diffTrees({ from: t1, to: t2 });
      expect(diff).toEqual([
        { path: 'a.txt', change: 'modified' },
        { path: 'c.txt', change: 'added' },
        { path: 'sub/b.txt', change: 'deleted' },
      ]);
      expect(await store.diffTrees({ from: t1, to: t1 })).toEqual([]);
    });

    it('excludePatterns exclude matching entries without modifying sourceDir', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(path.join(f.sourceDir, 'snapshot'), { recursive: true });
      nodeFs.mkdirSync(path.join(f.sourceDir, 'node_modules', 'pkg'), { recursive: true });
      nodeFs.writeFileSync(path.join(f.sourceDir, 'snapshot', 'state.json'), 'excluded');
      nodeFs.writeFileSync(path.join(f.sourceDir, 'node_modules', 'pkg', 'index.js'), 'excluded');
      nodeFs.writeFileSync(path.join(f.sourceDir, 'junk.tmp'), 'excluded');
      nodeFs.mkdirSync(path.join(f.sourceDir, 'sub'), { recursive: true });
      nodeFs.writeFileSync(path.join(f.sourceDir, 'sub', 'deep.tmp'), 'excluded');
      nodeFs.writeFileSync(path.join(f.sourceDir, 'snapshot.txt'), 'keep');
      nodeFs.writeFileSync(path.join(f.sourceDir, 'keep.tmp.bak'), 'keep');
      nodeFs.writeFileSync(path.join(f.sourceDir, 'keep.txt'), 'keep');

      const tree = await store.captureDirectory({
        sourceDir: f.sourceDir,
        excludePatterns: ['snapshot/', '*.tmp', 'node_modules'],
      });
      const entries = await store.listEntries({ tree });
      const filePaths = entries.filter(e => e.kind !== 'directory').map(e => e.path);
      expect(filePaths).toEqual(['keep.tmp.bak', 'keep.txt', 'snapshot.txt']);

      // Source directory still holds every file.
      expect(nodeFs.existsSync(path.join(f.sourceDir, 'snapshot', 'state.json'))).toBe(true);
      expect(nodeFs.existsSync(path.join(f.sourceDir, 'junk.tmp'))).toBe(true);
      expect(nodeFs.existsSync(path.join(f.sourceDir, 'sub', 'deep.tmp'))).toBe(true);
    });

    it('materializeTree (full and prefix) preserves bytes, modes, symlinks and extra dest files', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(path.join(f.sourceDir, 'sub'), { recursive: true });
      const binary = Buffer.from([0, 255, 0, 128, 10, 13, 1, 254, 0]);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'sub', 'data.bin'), binary);
      fsSetExec(path.join(f.sourceDir, 'sub', 'data.bin'));
      nodeFs.writeFileSync(path.join(f.sourceDir, '目录-你好.txt'), '中文内容🚀', 'utf8');
      nodeFs.writeFileSync(path.join(f.sourceDir, 'sub', 'inner-target.txt'), 'inner');
      nodeFs.symlinkSync('data.bin', path.join(f.sourceDir, 'sub', 'inner-link'));
      nodeFs.symlinkSync('sub/data.bin', path.join(f.sourceDir, 'root-link'));

      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });

      // Full materialization.
      nodeFs.mkdirSync(f.destDir, { recursive: true });
      nodeFs.writeFileSync(path.join(f.destDir, 'extra.txt'), 'do not delete');
      await store.materializeTree({ tree, destination: f.destDir });
      expect(nodeFs.readFileSync(path.join(f.destDir, 'extra.txt'), 'utf8')).toBe('do not delete');
      expect(nodeFs.readFileSync(path.join(f.destDir, 'sub', 'data.bin'))).toEqual(binary);
      expect((nodeFs.statSync(path.join(f.destDir, 'sub', 'data.bin')).mode & 0o111)).not.toBe(0);
      expect(nodeFs.readFileSync(path.join(f.destDir, '目录-你好.txt'), 'utf8')).toBe('中文内容🚀');
      expect(nodeFs.readlinkSync(path.join(f.destDir, 'root-link'))).toBe('sub/data.bin');
      expect(nodeFs.readlinkSync(path.join(f.destDir, 'sub', 'inner-link'))).toBe('data.bin');

      // Prefix materialization places directory contents at destination root.
      const prefixDest = path.join(f.root, 'dest-sub');
      await store.materializeTree({ tree, prefix: 'sub', destination: prefixDest });
      expect(nodeFs.readFileSync(path.join(prefixDest, 'data.bin'))).toEqual(binary);
      expect(nodeFs.readFileSync(path.join(prefixDest, 'inner-target.txt'), 'utf8')).toBe('inner');
      expect(nodeFs.readlinkSync(path.join(prefixDest, 'inner-link'))).toBe('data.bin');
      expect(nodeFs.existsSync(path.join(prefixDest, '目录-你好.txt'))).toBe(false);

      // listEntries shape and prefix filter.
      const entries = await store.listEntries({ tree });
      const execEntry = entries.find(e => e.path === 'sub/data.bin');
      expect(execEntry).toMatchObject({ kind: 'executable', size: binary.length });
      expect(entries.find(e => e.path === 'root-link')).toMatchObject({ kind: 'symlink' });
      const subEntries = await store.listEntries({ tree, prefix: 'sub' });
      expect(subEntries.map(e => e.path)).toEqual(['sub', 'sub/data.bin', 'sub/inner-link', 'sub/inner-target.txt']);
    });

    it('captureDirectory rejects absolute and escaping symlinks with unsafe_path / not_applied', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      const outsideFile = path.join(f.root, 'outside-target.txt');
      nodeFs.writeFileSync(outsideFile, 'outside');

      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.symlinkSync(outsideFile, path.join(f.sourceDir, 'abs-link'));
      await expectEngineError(
        () => store.captureDirectory({ sourceDir: f.sourceDir }),
        'unsafe_path',
      );

      nodeFs.rmSync(path.join(f.sourceDir, 'abs-link'));
      nodeFs.symlinkSync('../outside-target.txt', path.join(f.sourceDir, 'esc-link'));
      await expectEngineError(
        () => store.captureDirectory({ sourceDir: f.sourceDir }),
        'unsafe_path',
      );

      // Safe internal relative symlink succeeds and points back into root on materialize.
      nodeFs.rmSync(path.join(f.sourceDir, 'esc-link'));
      nodeFs.writeFileSync(path.join(f.sourceDir, 'real.txt'), 'real');
      nodeFs.symlinkSync('real.txt', path.join(f.sourceDir, 'safe-link'));
      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });
      await store.materializeTree({ tree, destination: f.destDir });
      expect(nodeFs.readlinkSync(path.join(f.destDir, 'safe-link'))).toBe('real.txt');
    });

    it('readFiles returns exact bytes in batches and rejects missing paths with unknown_id', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'one.bin'), Buffer.from([0, 1, 2, 255]));
      nodeFs.writeFileSync(path.join(f.sourceDir, 'two.txt'), 'two-text');
      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });

      const map = await store.readFiles({ tree, paths: ['two.txt', 'one.bin'] });
      expect(map.size).toBe(2);
      expect(Array.from(map.get('one.bin')!)).toEqual([0, 1, 2, 255]);
      expect(Buffer.from(map.get('two.txt')!).toString('utf8')).toBe('two-text');

      await expectEngineError(
        () => store.readFiles({ tree, paths: ['missing-nope.txt'] }),
        'unknown_id',
      );
      await expectEngineError(
        () => store.materializeTree({ tree, prefix: 'no-such-dir', destination: f.destDir }),
        'unknown_id',
      );
      await expectEngineError(
        () => store.materializeTree({ tree: 'f'.repeat(40) as TreeId, destination: f.destDir }),
        'unknown_id',
      );
    });

    // ------------------------------------------------------------------
    // 3. Single Linear Version Chain & appendVersion
    // ------------------------------------------------------------------

    it('appendVersion maintains a strict linear parent chain with metadata round-trip', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      expect(await store.readLatest()).toBeNull();
      expect(await store.listVersions()).toEqual([]);

      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'x'), '1');
      const t1 = await store.captureDirectory({ sourceDir: f.sourceDir });
      const r1 = await store.appendVersion({ expected: null, tree: t1, summary: '第一版\nline2', metadata: '{"k":"值"}' });
      expect(r1.kind).toBe('applied');
      if (r1.kind !== 'applied') return;
      expect(r1.version.parent).toBeNull();
      expect(r1.version.tree).toBe(t1);
      expect(r1.version.summary).toBe('第一版\nline2');
      expect(r1.version.metadata).toBe('{"k":"值"}');
      expect(typeof r1.version.createdAt).toBe('string');

      nodeFs.writeFileSync(path.join(f.sourceDir, 'x'), '2');
      const t2 = await store.captureDirectory({ sourceDir: f.sourceDir });
      const r2 = await store.appendVersion({ expected: r1.version.id, tree: t2, summary: 'v2' });
      expect(r2.kind).toBe('applied');
      if (r2.kind !== 'applied') return;
      expect(r2.version.parent).toBe(r1.version.id);
      expect(r2.version.metadata).toBeNull();

      expect((await store.readLatest())?.id).toBe(r2.version.id);
      expect(await store.getVersion(r1.version.id)).toEqual(r1.version);
      expect(await store.getVersion('0'.repeat(40) as VersionId)).toBeNull();
      expect((await store.listVersions()).map(v => v.id)).toEqual([r2.version.id, r1.version.id]);
      expect((await store.listVersions({ limit: 1 })).map(v => v.id)).toEqual([r2.version.id]);
    });

    it('stale expected yields mismatch{current}, and A->B->A yields a fresh VersionId', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'x'), 'A');
      const tA = await store.captureDirectory({ sourceDir: f.sourceDir });
      const rA = await store.appendVersion({ expected: null, tree: tA, summary: 'A' });
      if (rA.kind !== 'applied') throw new Error('expected initial append applied');

      nodeFs.writeFileSync(path.join(f.sourceDir, 'x'), 'B');
      const tB = await store.captureDirectory({ sourceDir: f.sourceDir });
      const rB = await store.appendVersion({ expected: rA.version.id, tree: tB, summary: 'B' });
      if (rB.kind !== 'applied') throw new Error('expected second append applied');

      const stale = await store.appendVersion({ expected: rA.version.id, tree: tA, summary: 'stale-A' });
      expect(stale).toEqual({ kind: 'mismatch', current: rB.version.id });
      expect((await store.readLatest())?.id).toBe(rB.version.id);

      const backToA = await store.appendVersion({ expected: rB.version.id, tree: tA, summary: 'A-again' });
      expect(backToA.kind).toBe('applied');
      if (backToA.kind !== 'applied') return;
      expect(backToA.version.id).not.toBe(rA.version.id);
      expect(backToA.version.tree).toBe(tA);
      expect(backToA.version.parent).toBe(rB.version.id);
    });

    it('appendVersion rejects unknown tree or unknown parent id with unknown_id before writing', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'x'), 'A');
      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });

      await expectEngineError(
        () => store.appendVersion({ expected: null, tree: '1'.repeat(40) as TreeId, summary: 'bad-tree' }),
        'unknown_id',
      );
      await expectEngineError(
        () => store.appendVersion({ expected: '2'.repeat(40) as VersionId, tree, summary: 'bad-parent' }),
        'unknown_id',
      );
      expect(await store.readLatest()).toBeNull();
    });

    // ------------------------------------------------------------------
    // 4. Named Slot Atomic CAS & Cross-Guards
    // ------------------------------------------------------------------

    it('slot CAS round-trips binary payload and retainedTrees and rejects stale revisions', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      expect(await store.readSlot('op-1')).toBeNull();

      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'a'), 'a');
      const retainTree = await store.captureDirectory({ sourceDir: f.sourceDir });
      const payload1 = new Uint8Array([0, 255, 42, 0, 200]);
      const cas1 = await store.compareAndSwapSlot({
        slot: 'op-1',
        expectedRevision: null,
        nextPayload: payload1,
        retainTrees: [retainTree],
      });
      expect(cas1.kind).toBe('applied');
      if (cas1.kind !== 'applied') return;
      const slot1 = await store.readSlot('op-1');
      expect(slot1?.revision).toBe(cas1.revision);
      expect(Array.from(slot1?.payload ?? [])).toEqual([0, 255, 42, 0, 200]);
      expect(slot1?.retainedTrees).toEqual([retainTree]);

      const cas2 = await store.compareAndSwapSlot({
        slot: 'op-1',
        expectedRevision: cas1.revision,
        nextPayload: new Uint8Array([1, 2]),
      });
      expect(cas2.kind).toBe('applied');
      if (cas2.kind !== 'applied') return;

      const stale = await store.compareAndSwapSlot({
        slot: 'op-1',
        expectedRevision: cas1.revision,
        nextPayload: new Uint8Array([9]),
      });
      expect(stale.kind).toBe('mismatch');
      if (stale.kind !== 'mismatch') return;
      expect(stale.current?.revision).toBe(cas2.revision);
      expect(Array.from(stale.current?.payload ?? [])).toEqual([1, 2]);
    });

    it('appendVersion slotGuards and head expected are enforced atomically in one transaction', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'a'), '1');
      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });

      const cas = await store.compareAndSwapSlot({
        slot: 'guard-slot',
        expectedRevision: null,
        nextPayload: new Uint8Array([1]),
      });
      if (cas.kind !== 'applied') throw new Error('expected slot CAS applied');
      const casUpdated = await store.compareAndSwapSlot({
        slot: 'guard-slot',
        expectedRevision: cas.revision,
        nextPayload: new Uint8Array([2]),
      });
      if (casUpdated.kind !== 'applied') throw new Error('expected slot CAS update applied');

      const blocked = await store.appendVersion({
        expected: null,
        tree,
        summary: 'guarded',
        slotGuards: [{ slot: 'guard-slot', expectedRevision: cas.revision }],
      });
      expect(blocked.kind).toBe('mismatch');
      expect(await store.readLatest()).toBeNull();
      expect((await store.readSlot('guard-slot'))?.revision).toBe(casUpdated.revision);

      const allowed = await store.appendVersion({
        expected: null,
        tree,
        summary: 'guarded-ok',
        slotGuards: [{ slot: 'guard-slot', expectedRevision: casUpdated.revision }],
      });
      expect(allowed.kind).toBe('applied');
      expect((await store.readLatest())?.summary).toBe('guarded-ok');
    });

    it('compareAndSwapSlot guardLatestVersion mismatch leaves slot untouched', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'a'), '1');
      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });
      const v1 = await store.appendVersion({ expected: null, tree, summary: 'v1' });
      if (v1.kind !== 'applied') throw new Error('expected v1 applied');

      const slot0 = await store.compareAndSwapSlot({
        slot: 'op-g',
        expectedRevision: null,
        nextPayload: new Uint8Array([10]),
      });
      if (slot0.kind !== 'applied') throw new Error('expected slot applied');

      const wrongHead = await store.compareAndSwapSlot({
        slot: 'op-g',
        expectedRevision: slot0.revision,
        nextPayload: new Uint8Array([20]),
        guardLatestVersion: '3'.repeat(40) as VersionId,
      });
      expect(wrongHead.kind).toBe('mismatch');
      expect(await store.readSlot('op-g')).toMatchObject({ revision: slot0.revision });

      const good = await store.compareAndSwapSlot({
        slot: 'op-g',
        expectedRevision: slot0.revision,
        nextPayload: new Uint8Array([20]),
        guardLatestVersion: v1.version.id,
      });
      expect(good.kind).toBe('applied');
      expect(Array.from((await store.readSlot('op-g'))?.payload ?? [])).toEqual([20]);
    });

    // ------------------------------------------------------------------
    // 5. Storage Stats & Lossless Maintenance
    // ------------------------------------------------------------------

    it('stats are non-negative and maintain() preserves history and slot-retained unpublished trees', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'pub.txt'), 'published');
      const publishedTree = await store.captureDirectory({ sourceDir: f.sourceDir });
      const v1 = await store.appendVersion({ expected: null, tree: publishedTree, summary: 'published-1' });
      if (v1.kind !== 'applied') throw new Error('expected v1 applied');

      nodeFs.writeFileSync(path.join(f.sourceDir, 'unpub.txt'), 'unpublished-only');
      const unpublishedTree = await store.captureDirectory({ sourceDir: f.sourceDir });
      const slot = await store.compareAndSwapSlot({
        slot: 'retain-slot',
        expectedRevision: null,
        nextPayload: new Uint8Array([7]),
        retainTrees: [unpublishedTree],
      });
      expect(slot.kind).toBe('applied');

      const statsBefore = await store.stats();
      for (const value of Object.values(statsBefore)) {
        expect(typeof value).toBe('number');
        expect(value).toBeGreaterThanOrEqual(0);
      }

      const maintained = await store.maintain();
      expect(maintained.kind).toBe('completed');
      if (maintained.kind !== 'completed') return;
      for (const snap of [maintained.before, maintained.after]) {
        for (const value of Object.values(snap)) {
          expect(typeof value).toBe('number');
          expect(value).toBeGreaterThanOrEqual(0);
        }
      }

      expect((await store.readLatest())?.id).toBe(v1.version.id);
      expect((await store.getVersion(v1.version.id))?.summary).toBe('published-1');
      const unpubFiles = await store.readFiles({ tree: unpublishedTree, paths: ['unpub.txt'] });
      expect(Buffer.from(unpubFiles.get('unpub.txt')!).toString('utf8')).toBe('unpublished-only');
      const unpubDest = path.join(f.root, 'unpub-materialized');
      await store.materializeTree({ tree: unpublishedTree, destination: unpubDest });
      expect(nodeFs.readFileSync(path.join(unpubDest, 'unpub.txt'), 'utf8')).toBe('unpublished-only');
      const pubFiles = await store.readFiles({ tree: publishedTree, paths: ['pub.txt'] });
      expect(Buffer.from(pubFiles.get('pub.txt')!).toString('utf8')).toBe('published');
      const slotAfter: SlotRecord | null = await store.readSlot('retain-slot');
      expect(slotAfter?.retainedTrees).toContain(unpublishedTree);
    });

    // ------------------------------------------------------------------
    // 6. Pre-aborted Maintain
    // ------------------------------------------------------------------

    it('maintain with a pre-aborted AbortSignal returns cancelled without damage', async () => {
      const f = await prepare();
      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
      });
      const controller = new AbortController();
      controller.abort();
      expect(await store.maintain({ signal: controller.signal })).toEqual({ kind: 'cancelled' });
      expect(await store.maintain({ signal: undefined })).toMatchObject({ kind: 'completed' });
    });

    // ------------------------------------------------------------------
    // 7. Diagnostic Isolation
    // ------------------------------------------------------------------

    it('throwing onDiagnostic callbacks never overturn writes, opens or diagnostic delivery', async () => {
      const f = await prepare();
      const throwingDiag = (): void => {
        throw new Error('diagnostic callback failure must be isolated');
      };

      const store = await harness.openVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        mode: 'create-if-absent',
        onDiagnostic: throwingDiag,
      });
      nodeFs.mkdirSync(f.sourceDir);
      nodeFs.writeFileSync(path.join(f.sourceDir, 'd.txt'), 'durable-data');
      const tree = await store.captureDirectory({ sourceDir: f.sourceDir });
      const appended = await store.appendVersion({ expected: null, tree, summary: 'survives-callback-throw' });
      expect(appended.kind).toBe('applied');
      expect((await store.readLatest())?.summary).toBe('survives-callback-throw');

      const ro = await harness.openReadonlyVersionEngine({
        storeDir: f.storeDir,
        fs: f.fs,
        onDiagnostic: throwingDiag,
      });
      expect(await ro.readLatest()).toMatchObject({ summary: 'survives-callback-throw' });

      if (harness.emitTestDiagnostic) {
        harness.emitTestDiagnostic(f.storeDir, { stage: 'contract_test', message: 'synthetic diagnostic' });
        expect((await store.readLatest())?.summary).toBe('survives-callback-throw');
      }
    });
  });
}

function fsSetExec(filePath: string): void {
  nodeFs.chmodSync(filePath, 0o755);
}

