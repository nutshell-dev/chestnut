import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import {
  createSkillDomainMigration,
  type SkillDomainMigrationRecord,
} from '../../../src/foundation/skill-system/domain-migration.js';
import { createSkillDomainRegistry } from '../../../src/foundation/skill-system/domain-registry.js';
import { createSkillDomainWriter } from '../../../src/foundation/skill-system/domain-write.js';
import { openSkillDomain } from '../../../src/foundation/skill-system/domain-factory.js';
import { withRoutedStore } from '../../../src/foundation/skill-system/fixed-read.js';
import type { SkillPoolBinding } from '../../../src/foundation/skill-system/pool-binding.js';
import { createSkillVersionRefStore } from '../../../src/foundation/skill-system/version-ref.js';
import { planPoolFence } from '../../../src/foundation/skill-system/write-fence.js';
import {
  createVersionStore,
  inspectVersionRepository,
  openVersionStoreArchive,
  type VersionId,
} from '../../../src/foundation/version-store/index.js';
import {
  REAL_VERSION_STORE_ACCESS,
  type VersionStoreAccess,
} from '../../../src/foundation/skill-system/version-store-access.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir } from '../../utils/temp.js';

const sentinel = new Error('injected VersionStoreAccess was consulted');
const throwing: VersionStoreAccess = {
  inspectRepository: async () => { throw sentinel; },
  openStore: async () => { throw sentinel; },
  openArchive: async () => { throw sentinel; },
};
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });

async function makeBinding(root: string): Promise<{ binding: SkillPoolBinding; domainParent: string }> {
  const clawspace = path.join(root, 'clawspace');
  return {
    binding: {
      repositoryDir: path.join(clawspace, 'dispatch-skills'),
      workspaceParent: path.join(clawspace, '.dispatch-workspaces'),
      stateDir: path.join(clawspace, '.dispatch-version-state'),
      routingDir: path.join(clawspace, '.dispatch-pool-routing'),
    },
    domainParent: path.join(root, 'authorized-domains'),
  };
}

describe('VersionStoreAccess seam', () => {
  it('real access is exactly the VersionStore public entries', () => {
    expect(REAL_VERSION_STORE_ACCESS.inspectRepository).toBe(inspectVersionRepository);
    expect(REAL_VERSION_STORE_ACCESS.openStore).toBe(createVersionStore);
    expect(REAL_VERSION_STORE_ACCESS.openArchive).toBe(openVersionStoreArchive);
    expect(Object.isFrozen(REAL_VERSION_STORE_ACCESS)).toBe(true);
  });

  it('domain-factory consults the injected access', async () => {
    const root = await createTrackedTempDir('version-store-access-factory-');
    const { domainParent } = await makeBinding(root);
    await expect(openSkillDomain({
      domainParent, fsFactory, audit: makeAudit().audit, versionStore: throwing,
    }, {
      poolId: 'pool-a' as never, domainId: 'domain-a' as never, create: true,
    })).rejects.toBe(sentinel);
  });

  it('fixed-read consults the injected archive access', async () => {
    const root = await createTrackedTempDir('version-store-access-read-');
    const { binding } = await makeBinding(root);
    await expect(withRoutedStore({
      source: 'archive', poolId: 'pool-a' as never,
      repositoryDir: path.join(root, 'archive'), originalRepositoryDir: path.join(root, 'original'),
    }, {
      routingDir: binding.routingDir,
      workspaceParent: binding.workspaceParent,
      fsFactory,
      audit: makeAudit().audit,
      legacyStore: null,
      versionStore: throwing,
    }, async () => undefined)).rejects.toBe(sentinel);
  });

  it('domain-migration consults the injected access', async () => {
    const root = await createTrackedTempDir('version-store-access-migration-');
    const { binding, domainParent } = await makeBinding(root);
    const migration = createSkillDomainMigration({
      fsFactory, audit: makeAudit().audit, versionStore: throwing,
    });
    await expect(migration.prepareOrResume({
      migrationId: 'seam-migration', binding, domainParent,
    })).rejects.toHaveProperty('cause', sentinel);
  });

  it('domain-writer forwards the injected access to domain-factory', async () => {
    const root = await createTrackedTempDir('version-store-access-writer-');
    const { binding, domainParent } = await makeBinding(root);
    const { audit } = makeAudit();
    const registry = createSkillDomainRegistry({ routingDir: binding.routingDir, fsFactory, audit });
    const initialized = await registry.initialize();
    const targets = planPoolFence(binding, 'seam-migration');
    const migrationRoute = {
      migrationId: 'seam-migration',
      legacyRepositoryDir: binding.repositoryDir,
      legacyStateArchive: targets.find(target => target.role === 'state')!.archivePath,
      legacyWorkspaceArchive: targets.find(target => target.role === 'workspaces')!.archivePath,
      legacyRepositoryArchive: targets.find(target => target.role === 'repository')!.archivePath,
    };
    const view = await registry.advanceView({
      requestId: 'seam-cutover', expectedEpoch: initialized.epoch, versions: [], migrationRoute,
    });
    const enabled = await registry.enableWrites({
      requestId: 'seam-enable', migrationId: 'seam-migration', expectedEpoch: view.epoch,
    });
    const refs = createSkillVersionRefStore({
      routingDir: binding.routingDir, legacyRepositoryDir: binding.repositoryDir, fsFactory, audit,
    });
    const record: SkillDomainMigrationRecord = {
      schema: 1,
      kind: 'skill-domain-migration',
      migrationId: 'seam-migration',
      inputDigest: sha256Hex(JSON.stringify({ binding, domainParent })),
      binding,
      domainParent,
      poolId: enabled.poolId,
      epoch: enabled.epoch,
      state: 'cutover_read',
      pendingStep: null,
      legacy: {
        repositoryDir: binding.repositoryDir,
        workspaceParent: binding.workspaceParent,
        stateDir: binding.stateDir,
        repositoryArchive: migrationRoute.legacyRepositoryArchive,
        workspaceArchive: migrationRoute.legacyWorkspaceArchive,
        stateArchive: migrationRoute.legacyStateArchive,
        repositoryId: 'legacy-repository',
      },
      frozen: {
        repositoryId: 'legacy-repository', version: 'legacy-version' as VersionId, members: [],
      },
      registrationIntents: [],
      members: [],
      cutoverIntent: {
        ...migrationRoute,
        requestId: 'seam-cutover',
        expectedEpoch: initialized.epoch,
        baselineDigest: 'empty-baseline',
      },
      cutoverEvidence: {
        requestId: 'seam-cutover', viewId: view.viewId, viewEpoch: view.epoch, routeEpoch: enabled.epoch,
      },
      rollbacks: [],
    };
    const routingFs = fsFactory(binding.routingDir);
    await routingFs.ensureDir('migrations');
    await routingFs.writeAtomic('migrations/seam-migration.domain.json', JSON.stringify(record, null, 2));
    const source = path.join(root, 'source');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: alpha\ndescription: alpha\n---\n# alpha\n');
    const writer = createSkillDomainWriter({
      binding, fsFactory, audit, versionRefs: refs, versionStore: throwing,
    });
    await expect(writer.importSkill({
      name: 'alpha', source, operationId: 'seam-import',
      basis: { actor: 'seam-test', reason: 'prove access forwarding', sourceRefs: [] },
    })).rejects.toBe(sentinel);
  });
});
