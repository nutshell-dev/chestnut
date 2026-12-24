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
import { VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import { publishFiles } from './helpers/workspace-fixture.js';

async function withLayout(
  prefix: string,
  run: (layout: LibraryAddress) => Promise<void>,
): Promise<void> {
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
  });
}

function inspect(address: LibraryAddress) {
  return inspectVersionRepository({
    ownerRoot: address.ownerRoot,
    libraryId: address.libraryId,
    fsFactory: address.fsFactory,
  });
}

describe('Phase2345 C LIBRARY-LAYOUT', { timeout: VERSION_SUITE_LONG_RUNNER_TIMEOUT_MS }, () => {
  it('places a library under <owner>/version-store/<id>/repository with a sibling workspaces directory', async () => {
    await withLayout('phase2345-layout-', async lib => {
      const store = await open(lib);

      expect(fsSync.statSync(path.join(lib.repositoryDir, '.git')).isDirectory()).toBe(true);
      const workspace = await store.begin({ operationId: 'layout-begin', base: await store.readPublished() });
      expect(workspace.path.startsWith(`${lib.workspaceParent}${path.sep}`)).toBe(true);
    });
  });

  it('rejects invalid library ids without creating anything', async () => {
    await withLayout('phase2345-invalid-id-', async lib => {
      const invalidIds = ['', 'A', '../x', 'a/b', '.hidden', '.deleting', 'a'.repeat(129)];

      const harness = createRealAudit(lib.ownerRoot, lib.durability);
      for (const libraryId of invalidIds) {
        await expect(createVersionStore({
          ownerRoot: lib.ownerRoot,
          libraryId,
          fsFactory: lib.fsFactory,
          audit: harness.audit,
          openMode: 'create-if-absent',
        })).rejects.toMatchObject({ kind: 'invalid_argument' });
        expect(fsSync.existsSync(path.join(lib.ownerRoot, 'version-store'))).toBe(false);
      }
      harness.dispose();
    });
  });

  it('existing mode on an absent library fails with repository_absent', async () => {
    await withLayout('phase2345-layout-absent-', async lib => {
      await expect(open(lib, 'existing')).rejects.toMatchObject({ kind: 'repository_absent' });
      expect(fsSync.existsSync(path.join(lib.ownerRoot, 'version-store'))).toBe(false);
    });
  });

  it('two libraries under one owner are independent', async () => {
    await withLayout('phase2345-independent-', async alpha => {
      const beta = libraryAt(alpha.ownerRoot, 'beta');
      const alphaStore = await open(alpha);
      const betaStore = await open(beta);

      await publishFiles(alphaStore, 'alpha-content', 'skills/a', {
        'skills/a/SKILL.md': 'alpha only\n',
      }, null);
      await publishFiles(betaStore, 'beta-content', 'skills/a', {
        'skills/a/SKILL.md': 'beta only\n',
      }, null);

      expect((await alphaStore.history('skills/a')).map(entry => entry.operationId)).toEqual(['alpha-content-publish']);
      expect((await betaStore.history('skills/a')).map(entry => entry.operationId)).toEqual(['beta-content-publish']);
    });
  });

  it('inspectVersionRepository addresses by owner and id', async () => {
    await withLayout('phase2345-inspect-address-', async lib => {
      await expect(inspect(lib)).resolves.toEqual({ kind: 'absent' });
      await open(lib);
      await expect(inspect(lib)).resolves.toMatchObject({ kind: 'ready' });
    });
  });

  it('VERSION_STORE_SNAPSHOT_IGNORE is exactly the version-store directory', () => {
    expect(VERSION_STORE_SNAPSHOT_IGNORE).toEqual(['version-store/']);
  });
});
