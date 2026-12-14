import * as path from 'path';
import { formatErr, newUuid } from '../node-utils/index.js';
import {
  emitVersionStoreLibraryDeleted,
  emitVersionStoreLibraryDeleteFailed,
} from './audit-emit.js';
import {
  assertLibraryAddress,
  LIBRARY_REPOSITORY_DIR,
  LIBRARY_WORKSPACES_DIR,
  VERSION_STORE_DELETING_DIR,
  VERSION_STORE_DIR,
} from './library-layout.js';
import { VersionStoreError, type DeleteLibraryOptions } from './version-types.js';

export async function deleteVersionStoreLibrary(options: DeleteLibraryOptions): Promise<void> {
  assertLibraryAddress(options.ownerRoot, options.libraryId);
  const id = options.libraryId;
  const rootDir = path.join(options.ownerRoot, VERSION_STORE_DIR);
  const rootFs = options.fsFactory(rootDir);
  const residueDir = path.join(VERSION_STORE_DELETING_DIR, id);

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
    if (names.some(name => name !== LIBRARY_REPOSITORY_DIR && name !== LIBRARY_WORKSPACES_DIR)) {
      throw new VersionStoreError('repository_incompatible', `library contains foreign entries: ${id}`, {
        context: { stage: 'delete-validate', evidence: names, commit: { kind: 'not_applied' } },
      });
    }
    try {
      await rootFs.moveDirAtomic(id, path.join(residueDir, newUuid()));
    } catch (cause) {
      emitVersionStoreLibraryDeleteFailed(options.audit, {
        libraryId: id,
        stage: 'detach',
        reason: formatErr(cause),
      });
      throw new VersionStoreError('backend_failure', `failed to detach library ${id}`, {
        cause,
        context: { stage: 'delete-detach', evidence: [id], commit: { kind: 'not_applied' } },
      });
    }
  }

  try {
    await rootFs.removeDir(residueDir);
  } catch (cause) {
    const residue = path.join(rootDir, residueDir);
    emitVersionStoreLibraryDeleteFailed(options.audit, {
      libraryId: id,
      stage: 'purge',
      reason: formatErr(cause),
      residue,
    });
    throw new VersionStoreError('backend_failure', `library ${id} detached but purge incomplete`, {
      cause,
      context: { stage: 'delete-purge', evidence: [residue], commit: { kind: 'not_applied' } },
    });
  }
  emitVersionStoreLibraryDeleted(options.audit, { libraryId: id });
}
