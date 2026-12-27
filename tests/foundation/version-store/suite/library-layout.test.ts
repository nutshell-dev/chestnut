import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createVersionStore,
  inspectVersionRepository,
  VERSION_STORE_SNAPSHOT_IGNORE,
} from '../../../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../utils/temp.js';
import { createRealAudit, libraryAt, type LibraryAddress } from './helpers/repository-fixture.js';
import { expectBytes, publishFiles } from './helpers/workspace-fixture.js';

async function withLayout(prefix: string, run: (layout: LibraryAddress) => Promise<void>): Promise<void> {
  const ownerRoot = await createTrackedTempDir(prefix);
  try {
    await run(libraryAt(ownerRoot, 'alpha'));
  } finally {
    await cleanupTempDir(ownerRoot);
  }
}

function open(address: LibraryAddress, openMode: 'existing' | 'create-if-absent' = 'create-if-absent') {
  return createVersionStore({
    ownerRoot: address.ownerRoot,
    libraryId: address.libraryId,
    fsFactory: address.fsFactory,
    audit: createRealAudit(address.ownerRoot, address.durability).audit,
    openMode,
    engineProvider: address.engineProvider,
  });
}

function inspect(address: LibraryAddress) {
  return inspectVersionRepository({
    ownerRoot: address.ownerRoot,
    libraryId: address.libraryId,
    fsFactory: address.fsFactory,
    engineProvider: address.engineProvider,
  });
}

describe('VS-LIBRARY-LAYOUT', () => {
  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('places L1 state in store/ and ordinary-directory workspaces beside it', async () => {
    await withLayout('phase2399-layout-', async lib => {
      const store = await open(lib);
      expect(fsSync.statSync(lib.storeDir).isDirectory()).toBe(true);
      expect(fsSync.existsSync(path.join(lib.repositoryDir, 'repository'))).toBe(false);
      const workspace = await store.begin({ operationId: 'layout-begin', base: await store.readPublished() });
      expect(workspace.path.startsWith(`${lib.workspaceParent}${path.sep}`)).toBe(true);
      expect(fsSync.statSync(workspace.path).isDirectory()).toBe(true);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('rejects invalid library ids without creating anything', async () => {
    await withLayout('phase2399-invalid-id-', async lib => {
      const harness = createRealAudit(lib.ownerRoot, lib.durability);
      for (const libraryId of ['', 'A', '../x', 'a/b', '.hidden', '.deleting', 'a'.repeat(129)]) {
        await expect(createVersionStore({
          ownerRoot: lib.ownerRoot,
          libraryId,
          fsFactory: lib.fsFactory,
          audit: harness.audit,
          openMode: 'create-if-absent',
          engineProvider: lib.engineProvider,
        })).rejects.toMatchObject({ kind: 'invalid_input' });
        expect(fsSync.existsSync(path.join(lib.ownerRoot, 'version-store'))).toBe(false);
      }
      harness.dispose();
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('existing mode on an absent library fails with repository_absent', async () => {
    await withLayout('phase2399-layout-absent-', async lib => {
      await expect(open(lib, 'existing')).rejects.toMatchObject({ kind: 'repository_absent' });
      expect(fsSync.existsSync(path.join(lib.ownerRoot, 'version-store'))).toBe(false);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('two libraries under one owner keep independent versions and bytes', async () => {
    await withLayout('phase2399-independent-', async alpha => {
      const beta = libraryAt(alpha.ownerRoot, 'beta');
      const alphaStore = await open(alpha);
      const betaStore = await open(beta);
      const a = await publishFiles(alphaStore, 'alpha-content', { 'skills/a/SKILL.md': 'alpha only\n' });
      const b = await publishFiles(betaStore, 'beta-content', { 'skills/a/SKILL.md': 'beta only\n' });
      expect((await alphaStore.history()).map(entry => entry.operationId)).toEqual(['alpha-content-publish']);
      expect((await betaStore.history()).map(entry => entry.operationId)).toEqual(['beta-content-publish']);
      expectBytes(await alphaStore.readFiles(a.version, ['skills/a/SKILL.md']), { 'skills/a/SKILL.md': 'alpha only\n' });
      expectBytes(await betaStore.readFiles(b.version, ['skills/a/SKILL.md']), { 'skills/a/SKILL.md': 'beta only\n' });
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('inspectVersionRepository addresses by owner and id', async () => {
    await withLayout('phase2399-inspect-address-', async lib => {
      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
      await open(lib);
      await expect(inspect(lib)).resolves.toMatchObject({ kind: 'ready' });
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  // @verifies VersionStore-IGNORE-DECLARATION
  it('VERSION_STORE_SNAPSHOT_IGNORE is exactly the version-store directory', () => {
    expect(VERSION_STORE_SNAPSHOT_IGNORE).toEqual(['version-store/']);
  });
});
