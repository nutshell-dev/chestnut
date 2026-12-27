import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AuditLog } from '../../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../../src/foundation/fs/index.js';
import {
  createVersionStore,
  deleteVersionStoreLibrary,
  inspectVersionRepository,
  VersionStoreError,
  type DeleteLibraryOptions,
} from '../../../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../utils/temp.js';
import { createRealAudit, libraryAt, treeFact, type LibraryAddress } from './helpers/repository-fixture.js';
import { publishFiles } from './helpers/workspace-fixture.js';

async function withLayout(prefix: string, libraryId: string, run: (layout: LibraryAddress) => Promise<void>): Promise<void> {
  const ownerRoot = await createTrackedTempDir(prefix);
  try {
    await run(libraryAt(ownerRoot, libraryId));
  } finally {
    await cleanupTempDir(ownerRoot);
  }
}

function open(address: LibraryAddress, audit?: AuditLog) {
  return createVersionStore({
    ownerRoot: address.ownerRoot,
    libraryId: address.libraryId,
    fsFactory: address.fsFactory,
    audit: audit ?? createRealAudit(address.ownerRoot, address.durability).audit,
    openMode: 'create-if-absent',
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

function deletion(address: LibraryAddress, audit: AuditLog, fsFactory = address.fsFactory): DeleteLibraryOptions {
  return { ownerRoot: address.ownerRoot, libraryId: address.libraryId, fsFactory, audit };
}

const libraryDir = (address: LibraryAddress): string => address.repositoryDir;
const residueDir = (address: LibraryAddress): string =>
  path.join(address.ownerRoot, 'version-store', '.deleting', address.libraryId);

describe('VS-LIBRARY-DELETE', () => {
  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('deletes a ready library and makes it absent', async () => {
    await withLayout('phase2399-delete-ready-', 'library', async lib => {
      await open(lib);
      await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot).audit));
      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
      expect(fsSync.existsSync(libraryDir(lib))).toBe(false);
      expect(fsSync.existsSync(residueDir(lib))).toBe(false);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('deleting an absent library fails and creates nothing', async () => {
    await withLayout('phase2399-delete-absent-', 'library', async lib => {
      await expect(deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot).audit)))
        .rejects.toMatchObject({ kind: 'repository_absent' });
      expect(fsSync.existsSync(path.join(lib.ownerRoot, 'version-store'))).toBe(false);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('refuses foreign entries and leaves the library untouched', async () => {
    await withLayout('phase2399-delete-foreign-', 'library', async lib => {
      await open(lib);
      fsSync.writeFileSync(path.join(libraryDir(lib), 'notes.txt'), 'foreign\n');
      const before = treeFact(libraryDir(lib));
      await expect(deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot).audit)))
        .rejects.toMatchObject({ kind: 'repository_incompatible' });
      expect(treeFact(libraryDir(lib))).toBe(before);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('deletes interrupted initialization residue', async () => {
    await withLayout('phase2399-delete-interrupted-', 'library', async lib => {
      fsSync.mkdirSync(lib.repositoryDir, { recursive: true });
      fsSync.writeFileSync(path.join(lib.repositoryDir, '.init.lock'), '4242');
      await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot).audit));
      expect(fsSync.existsSync(libraryDir(lib))).toBe(false);
      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('a detach failure leaves the library ready and operable', async () => {
    await withLayout('phase2399-delete-detach-failure-', 'library', async lib => {
      const store = await open(lib);
      const published = await publishFiles(store, 'detach-content', { 'skills/a/SKILL.md': 'still readable\n' });
      const rootFs = lib.fsFactory(path.join(lib.ownerRoot, 'version-store'));
      const cause = new Error('injected atomic detach failure');
      let hits = 0;
      const failingFs = new Proxy(rootFs, {
        get(target, property) {
          if (property === 'moveDirAtomic') return async (): Promise<void> => { hits++; throw cause; };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem;
      await expect(deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot).audit, () => failingFs)))
        .rejects.toMatchObject({ kind: 'engine_failure', cause, context: { stage: 'delete-detach' } });
      expect(hits).toBe(1);
      await expect(inspect(lib)).resolves.toMatchObject({ kind: 'ready' });
      await expect(store.readPublished()).resolves.toBe(published.version);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('a purge failure reports the residue and a retry completes it', async () => {
    await withLayout('phase2399-delete-purge-failure-', 'library', async lib => {
      await open(lib);
      const rootFs = lib.fsFactory(path.join(lib.ownerRoot, 'version-store'));
      const cause = new Error('injected purge failure');
      const residueRelative = path.join('.deleting', lib.libraryId);
      let hits = 0;
      const failingFs = new Proxy(rootFs, {
        get(target, property) {
          if (property === 'removeDir') {
            return async (relative: string): Promise<void> => {
              if (relative === residueRelative && hits++ === 0) throw cause;
              return target.removeDir(relative);
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem;
      const error = await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot).audit, () => failingFs))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { stage: 'delete-purge', evidence: [residueDir(lib)], commit: { kind: 'not_applied' } },
      });
      expect(hits).toBe(1);
      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
      expect(fsSync.existsSync(residueDir(lib))).toBe(true);
      await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot).audit));
      expect(fsSync.existsSync(residueDir(lib))).toBe(false);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('deleting one library leaves another intact', async () => {
    await withLayout('phase2399-delete-independent-', 'alpha', async alpha => {
      const beta = libraryAt(alpha.ownerRoot, 'beta');
      await open(alpha);
      const betaStore = await open(beta);
      const published = await publishFiles(betaStore, 'beta-survives', { 'skills/a/SKILL.md': 'beta survives\n' });
      await deleteVersionStoreLibrary(deletion(alpha, createRealAudit(alpha.ownerRoot).audit));
      await expect(inspect(alpha)).resolves.toEqual({ kind: 'absent' });
      await expect(inspect(beta)).resolves.toMatchObject({ kind: 'ready' });
      await expect(betaStore.readPublished()).resolves.toBe(published.version);
    });
  });

  // @verifies VersionStore-LIBRARY-LIFECYCLE
  it('emits deleted and delete_failed events', async () => {
    await withLayout('phase2399-delete-events-', 'library', async lib => {
      await open(lib);
      const sink = createRealAudit(lib.ownerRoot, lib.durability);
      const rootFs = lib.fsFactory(path.join(lib.ownerRoot, 'version-store'));
      const failingFs = new Proxy(rootFs, {
        get(target, property) {
          if (property === 'moveDirAtomic') return async (): Promise<void> => { throw new Error('injected event failure'); };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem;
      await expect(deleteVersionStoreLibrary(deletion(lib, sink.audit, () => failingFs)))
        .rejects.toMatchObject({ kind: 'engine_failure' });
      await deleteVersionStoreLibrary(deletion(lib, sink.audit));
      const events = await sink.readEvents();
      expect(events.filter(([type]) => type === 'directory_version_library_delete_failed')).toHaveLength(1);
      expect(events.filter(([type]) => type === 'directory_version_library_deleted'))
        .toEqual([['directory_version_library_deleted', 'library=library']]);
      sink.dispose();
    });
  });
});
