import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createVersionStore,
  deleteVersionStoreLibrary,
  inspectVersionRepository,
  openVersionStoreArchive,
} from '../../../src/foundation/version-store/index.js';
import { createSkillPool } from '../../../src/core/evolution-system/skill-pool.js';
import {
  REAL_VERSION_STORE_ACCESS,
  type VersionStoreAccess,
} from '../../../src/core/evolution-system/version-store-access.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTrackedTempDir } from '../../utils/temp.js';
import { createRealAudit } from './helpers/skill-pool-fixture.js';

const sentinel = new Error('injected VersionStoreAccess was consulted');
const fsFactory = (baseDir: string): FileSystem => createNoFsyncFileSystem(baseDir);

function pool(root: string, versionStore: VersionStoreAccess, audit: AuditLog) {
  return createSkillPool({
    poolDir: root,
    versionStoreRoot: root,
    rosterPath: path.join(root, 'clawspace', 'evolution', 'dispatch-skills.json'),
    fsFactory,
    audit,
    versionStore,
  });
}

describe('VersionStoreAccess seam', () => {
  it('real access is exactly the VersionStore public entries', () => {
    expect(REAL_VERSION_STORE_ACCESS.inspectRepository).toBe(inspectVersionRepository);
    expect(REAL_VERSION_STORE_ACCESS.openStore).toBe(createVersionStore);
    expect(REAL_VERSION_STORE_ACCESS.openArchive).toBe(openVersionStoreArchive);
    expect(REAL_VERSION_STORE_ACCESS.deleteLibrary).toBe(deleteVersionStoreLibrary);
    expect(Object.isFrozen(REAL_VERSION_STORE_ACCESS)).toBe(true);
  });

  it('skill-pool consults the injected repository inspection access', async () => {
    const root = await createTrackedTempDir('version-store-access-pool-inspect-');
    const auditHarness = createRealAudit(root, 'no-fsync');
    try {
      const throwing: VersionStoreAccess = {
        inspectRepository: async () => { throw sentinel; },
        openStore: async () => { throw new Error('openStore must not be reached'); },
        openArchive: async () => { throw new Error('openArchive must not be reached'); },
        deleteLibrary: async () => { throw new Error('deleteLibrary must not be reached'); },
      };
      await expect(pool(root, throwing, auditHarness.audit).readPublished('alpha')).rejects.toBe(sentinel);
    } finally {
      auditHarness.dispose();
    }
  });

  it('skill-pool consults the injected store open access after a ready inspection', async () => {
    const root = await createTrackedTempDir('version-store-access-pool-open-');
    const auditHarness = createRealAudit(root, 'no-fsync');
    try {
      const throwing: VersionStoreAccess = {
        inspectRepository: async () => ({ kind: 'ready', repositoryId: 'fixture-repository' }),
        openStore: async () => { throw sentinel; },
        openArchive: async () => { throw new Error('openArchive must not be reached'); },
        deleteLibrary: async () => { throw new Error('deleteLibrary must not be reached'); },
      };
      await expect(pool(root, throwing, auditHarness.audit).readPublished('alpha')).rejects.toBe(sentinel);
    } finally {
      auditHarness.dispose();
    }
  });
});
