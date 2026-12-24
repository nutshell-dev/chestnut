import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { AuditLog } from '../../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../../src/foundation/fs/index.js';
import {
  deleteVersionStoreLibrary,
  inspectVersionRepository,
  VersionStoreError,
  type DeleteLibraryOptions,
  type VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../../utils/temp.js';
import {
  cloneEmptyTemplateRepository,
  createRealAudit,
  libraryAt,
  openRepository,
  treeFact,
  type LibraryAddress,
} from './helpers/repository-fixture.js';
import { VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import { publishFiles } from './helpers/workspace-fixture.js';

async function withLayout(
  prefix: string,
  libraryId: string,
  run: (layout: LibraryAddress) => Promise<void>,
): Promise<void> {
  const ownerRoot = await createTrackedTempDir(prefix);
  try {
    await run(libraryAt(ownerRoot, libraryId));
  } finally {
    await cleanupTempDir(ownerRoot);
  }
}

async function open(address: LibraryAddress, audit?: AuditLog): Promise<VersionStore> {
  await cloneEmptyTemplateRepository(address.repositoryDir);
  const { store } = await openRepository({
    ...address,
    root: address.ownerRoot,
    fs: address.fsFactory(address.repositoryDir),
    createAudit: fileName => createRealAudit(address.ownerRoot, address.durability, fileName),
    cleanup: async () => {},
  }, { audit: audit ?? createRealAudit(address.ownerRoot, address.durability).audit, openMode: 'existing' });
  return store;
}

function inspect(address: LibraryAddress) {
  return inspectVersionRepository({
    ownerRoot: address.ownerRoot,
    libraryId: address.libraryId,
    fsFactory: address.fsFactory,
  });
}

function deletion(
  address: LibraryAddress,
  audit: AuditLog,
  fsFactory: (baseDir: string) => FileSystem = address.fsFactory,
): DeleteLibraryOptions {
  return {
    ownerRoot: address.ownerRoot,
    libraryId: address.libraryId,
    fsFactory,
    audit,
  };
}

function libraryDir(address: LibraryAddress): string {
  return path.dirname(address.repositoryDir);
}

function residueDir(address: LibraryAddress): string {
  return path.join(address.ownerRoot, 'version-store', '.deleting', address.libraryId);
}

describe('Phase2345 C LIBRARY-DELETE', { timeout: VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS }, () => {
  it('deletes a ready library and makes it absent', async () => {
    await withLayout('phase2345-delete-ready-', 'library', async lib => {
      await open(lib);

      await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot, lib.durability).audit));

      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
      expect(fsSync.existsSync(libraryDir(lib))).toBe(false);
      expect(fsSync.existsSync(residueDir(lib))).toBe(false);
    });
  });

  it('deleting an absent library fails and creates nothing', async () => {
    await withLayout('phase2345-delete-absent-', 'library', async lib => {
      await expect(deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot, lib.durability).audit)))
        .rejects.toMatchObject({ kind: 'repository_absent' });
      expect(fsSync.existsSync(path.join(lib.ownerRoot, 'version-store', '.deleting'))).toBe(false);
      expect(fsSync.existsSync(path.join(lib.ownerRoot, 'version-store'))).toBe(false);
    });
  });

  it('refuses a directory that contains foreign entries and leaves it untouched', async () => {
    await withLayout('phase2345-delete-foreign-', 'library', async lib => {
      await open(lib);
      fsSync.writeFileSync(path.join(libraryDir(lib), 'notes.txt'), 'foreign\n');
      const before = treeFact(libraryDir(lib));

      await expect(deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot, lib.durability).audit)))
        .rejects.toMatchObject({ kind: 'repository_incompatible' });
      expect(treeFact(libraryDir(lib))).toBe(before);
    });
  });

  it('deletes an interrupted initialization residue', async () => {
    await withLayout('phase2345-delete-interrupted-', 'library', async lib => {
      fsSync.mkdirSync(lib.repositoryDir, { recursive: true });
      fsSync.writeFileSync(path.join(lib.repositoryDir, '.version-store-init.lock'), '4242');

      await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot, lib.durability).audit));

      expect(fsSync.existsSync(libraryDir(lib))).toBe(false);
      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
    });
  });

  it('a detach failure leaves the library ready and operable', async () => {
    await withLayout('phase2345-delete-detach-failure-', 'library', async lib => {
      const store = await open(lib);
      const published = await publishFiles(store, 'detach-content', 'skills/a', {
        'skills/a/SKILL.md': 'still readable\n',
      }, null);
      const rootFs = lib.fsFactory(path.join(lib.ownerRoot, 'version-store'));
      const cause = new Error('injected atomic detach failure');
      let hits = 0;
      const failingFs = new Proxy(rootFs, {
        get(target, property) {
          if (property === 'moveDirAtomic') {
            return async (): Promise<void> => {
              hits++;
              throw cause;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem;

      await expect(deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot, lib.durability).audit, () => failingFs)))
        .rejects.toMatchObject({ kind: 'backend_failure', cause, context: { stage: 'delete-detach' } });
      expect(hits).toBe(1);
      await expect(inspect(lib)).resolves.toMatchObject({ kind: 'ready' });
      await expect(store.readPublished()).resolves.toBe(published.version);
    });
  });

  it('a purge failure reports the residue and a retry completes it', async () => {
    await withLayout('phase2345-delete-purge-failure-', 'library', async lib => {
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

      const error = await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot, lib.durability).audit, () => failingFs))
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure',
        cause,
        context: { stage: 'delete-purge', evidence: [residueDir(lib)], commit: { kind: 'not_applied' } },
      });
      expect(hits).toBe(1);
      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
      expect(fsSync.existsSync(residueDir(lib))).toBe(true);

      await deleteVersionStoreLibrary(deletion(lib, createRealAudit(lib.ownerRoot, lib.durability).audit));
      expect(fsSync.existsSync(residueDir(lib))).toBe(false);
    });
  });

  it('deleting one library leaves another intact', async () => {
    await withLayout('phase2345-delete-independent-', 'alpha', async alpha => {
      const beta = libraryAt(alpha.ownerRoot, 'beta');
      await open(alpha);
      const betaStore = await open(beta);
      const published = await publishFiles(betaStore, 'beta-survives', 'skills/a', {
        'skills/a/SKILL.md': 'beta survives\n',
      }, null);

      await deleteVersionStoreLibrary(deletion(alpha, createRealAudit(alpha.ownerRoot, alpha.durability).audit));

      await expect(inspect(alpha)).resolves.toEqual({ kind: 'absent' });
      await expect(inspect(beta)).resolves.toMatchObject({ kind: 'ready' });
      await expect(betaStore.readPublished()).resolves.toBe(published.version);
    });
  });

  it('emits deleted and delete_failed events', async () => {
    await withLayout('phase2345-delete-events-', 'library', async lib => {
      await open(lib);
      const sink = createRealAudit(lib.ownerRoot, lib.durability);
      const rootFs = lib.fsFactory(path.join(lib.ownerRoot, 'version-store'));
      const failingFs = new Proxy(rootFs, {
        get(target, property) {
          if (property === 'moveDirAtomic') {
            return async (): Promise<void> => { throw new Error('injected event failure'); };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }) as FileSystem;

      await expect(deleteVersionStoreLibrary(deletion(lib, sink.audit, () => failingFs)))
        .rejects.toMatchObject({ kind: 'backend_failure' });
      await deleteVersionStoreLibrary(deletion(lib, sink.audit));

      const events = await sink.readEvents();
      const failed = events.filter(([type]) => type === 'directory_version_library_delete_failed');
      const deleted = events.filter(([type]) => type === 'directory_version_library_deleted');
      expect(failed).toHaveLength(1);
      expect(failed[0]?.slice(1)).toEqual(expect.arrayContaining(['library=library', 'stage=detach']));
      expect(deleted).toEqual([['directory_version_library_deleted', 'library=library']]);
      sink.dispose();
    });
  });
});
