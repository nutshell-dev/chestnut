import { hostPath } from '../fs/index.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import {
  emitVersionStoreLibraryDeleted,
  emitVersionStoreLibraryDeleteFailed,
} from './audit-emit.js';
import {
  assertLibraryAddress,
  LIBRARY_STORE_DIR,
  LIBRARY_WORKSPACES_DIR,
  VERSION_STORE_DELETING_DIR,
  VERSION_STORE_DIR,
} from './library-layout.js';
import { VERSION_INIT_LOCK, VERSION_REPOSITORY_DESCRIPTOR } from './repository.js';
import { VersionStoreError, type DeleteLibraryOptions } from './version-types.js';

export async function deleteVersionStoreLibrary(options: DeleteLibraryOptions): Promise<void> {
  assertLibraryAddress(options.ownerRoot, options.libraryId);
  const id = options.libraryId;
  const rootDir = hostPath.join(options.ownerRoot, VERSION_STORE_DIR);
  const rootFs = options.fsFactory(rootDir);
  const residueDir = hostPath.join(VERSION_STORE_DELETING_DIR, id);

  const present = await rootFs.exists(id);
  const hasResidue = await rootFs.exists(residueDir);
  if (!present && !hasResidue) {
    throw new VersionStoreError('repository_absent', `library does not exist: ${id}`, {
      context: { stage: 'delete-validate', evidence: [id], commit: { kind: 'not_applied' } },
    });
  }

  if (present) {
    const entries = await rootFs.list(id, { includeDirs: true });
    const names = entries.map(entry => entry.name);
    const allowed = new Set([
      VERSION_REPOSITORY_DESCRIPTOR,
      LIBRARY_STORE_DIR,
      LIBRARY_WORKSPACES_DIR,
      VERSION_INIT_LOCK,
    ]);
    if (names.some(name => !allowed.has(name))) {
      throw new VersionStoreError('repository_incompatible', `library contains foreign entries: ${id}`, {
        context: { stage: 'delete-validate', evidence: names, commit: { kind: 'not_applied' } },
      });
    }
    try {
      await rootFs.moveDirAtomic(id, hostPath.join(residueDir, newUuid()));
    } catch (cause) {
      emitVersionStoreLibraryDeleteFailed(options.audit, {
        libraryId: id,
        stage: 'detach',
        reason: formatErr(cause),
      });
      throw new VersionStoreError('engine_failure', `failed to detach library ${id}`, {
        cause,
        context: { stage: 'delete-detach', evidence: [id], commit: { kind: 'not_applied' } },
      });
    }
  }

  try {
    await rootFs.removeDir(residueDir);
  } catch (cause) {
    const residue = hostPath.join(rootDir, residueDir);
    emitVersionStoreLibraryDeleteFailed(options.audit, {
      libraryId: id,
      stage: 'purge',
      reason: formatErr(cause),
      residue,
    });
    throw new VersionStoreError('engine_failure', `library ${id} detached but purge incomplete`, {
      cause,
      context: { stage: 'delete-purge', evidence: [residue], commit: { kind: 'not_applied' } },
    });
  }
  emitVersionStoreLibraryDeleted(options.audit, { libraryId: id });
}
