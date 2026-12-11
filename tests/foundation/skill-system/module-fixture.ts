/** SkillSystem module fixture: real SkillSystem persistence, controlled VersionStore world. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import {
  createSkillDomainMigration,
  createSkillDomainRegistry,
  planSkillDomain,
  type SkillBasis,
  type SkillDomainMigrationRecord,
  type SkillPoolBinding,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import {
  createSkillDomainWriter,
  type DomainImportRecord,
  type SkillDomainWriter,
} from '../../../src/foundation/skill-system/domain-write.js';
import type { DomainSkillEditRecord } from '../../../src/foundation/skill-system/edit-store.js';
import { createSkillVersionRefStore } from '../../../src/foundation/skill-system/version-ref.js';
import { createSkillVersionsInternal } from '../../../src/foundation/skill-system/version-service.js';
import type { VersionStore } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir } from '../../utils/temp.js';
import { createVersionStoreWorld } from './doubles/version-store-world.js';

export const DOMAIN_TEST_TIMEOUT_MS = 120_000;
export const domainBasis: SkillBasis = {
  actor: 'step-g-test', reason: 'isolated domain write', sourceRefs: ['fixture:step-g'],
};
export function domainSkillMd(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`;
}
export const domainFsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
export interface DomainServiceOverrides {
  fsFactory?: (baseDir: string) => FileSystem;
  audit?: AuditLog;
}

export async function createModuleFixture(options: {
  root?: string;
  names?: readonly string[];
  enableWrites?: boolean;
  migrationId?: string;
  legacyCancelledEdit?: boolean;
} = {}) {
  if (options.legacyCancelledEdit === true) {
    throw new Error('legacyCancelledEdit requires the real legacy protocol; use the integration fixture');
  }
  const root = options.root ?? await createTrackedTempDir('skill-domain-module-');
  const clawspace = path.join(root, 'clawspace');
  const binding: SkillPoolBinding = {
    repositoryDir: path.join(clawspace, 'dispatch-skills'),
    workspaceParent: path.join(clawspace, '.dispatch-workspaces'),
    stateDir: path.join(clawspace, '.dispatch-version-state'),
    routingDir: path.join(clawspace, '.dispatch-pool-routing'),
  };
  const domainParent = path.join(root, 'authorized-domains');
  const migrationId = options.migrationId ?? 'step-g-isolated-migration';
  const { audit, events } = makeAudit();
  const world = createVersionStoreWorld();
  const access = world.access();
  let sourceCounter = 0;
  const names = options.names ?? ['alpha'];

  function source(name: string, body = `# ${name} imported`): string {
    const directory = path.join(root, `source-${sourceCounter++}-${name}`);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'SKILL.md'), domainSkillMd(name, body));
    return directory;
  }
  function refs(overrides: DomainServiceOverrides = {}) {
    return createSkillVersionRefStore({
      routingDir: binding.routingDir,
      legacyRepositoryDir: binding.repositoryDir,
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
    });
  }
  function registry(overrides: DomainServiceOverrides = {}) {
    return createSkillDomainRegistry({
      routingDir: binding.routingDir,
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
    });
  }
  function migration(overrides: DomainServiceOverrides = {}) {
    return createSkillDomainMigration({
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
      versionStore: access,
    });
  }
  function service(overrides: DomainServiceOverrides = {}): Promise<SkillVersions> {
    return createSkillVersionsInternal({
      ...binding,
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
    }, { versionStore: access });
  }
  function writer(overrides: DomainServiceOverrides = {}): SkillDomainWriter {
    return createSkillDomainWriter({
      binding,
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
      versionRefs: refs(overrides),
      versionStore: access,
    });
  }
  function migrationRecord(): SkillDomainMigrationRecord {
    return JSON.parse(fs.readFileSync(
      path.join(binding.routingDir, 'migrations', `${migrationId}.domain.json`), 'utf8',
    )) as SkillDomainMigrationRecord;
  }
  function editRecord(editId: string): DomainSkillEditRecord {
    return JSON.parse(fs.readFileSync(
      path.join(binding.routingDir, 'edits', `${editId}.json`), 'utf8',
    )) as DomainSkillEditRecord;
  }
  function importRecord(operationId: string): DomainImportRecord {
    const file = `${sha256Hex(`domain-import:${operationId}`)}.json`;
    return JSON.parse(fs.readFileSync(
      path.join(binding.routingDir, 'imports', file), 'utf8',
    )) as DomainImportRecord;
  }
  function member(name: string, skillId?: string) {
    return registry().snapshot().then(record => {
      const matches = record.members.filter(item => item.name === name
        && (skillId === undefined || item.skillId === skillId));
      const selected = skillId === undefined && matches.length > 1
        ? matches.filter(item => item.state === 'active') : matches;
      if (selected.length !== 1) throw new Error(`expected one selected ${name} generation, got ${selected.length}`);
      return selected[0];
    });
  }
  async function domainStore(name: string, skillId?: string): Promise<Pick<VersionStore,
    'readPublished' | 'history' | 'inspectOperation' | 'listPrefixes' | 'pathRevision' | 'exportVersion'>> {
    const [selected, migrationFacts] = await Promise.all([member(name, skillId), registry().snapshot()]);
    const paths = planSkillDomain(domainParent, migrationFacts.poolId, selected.domainId);
    return world.repo(paths.repositoryDir);
  }

  fs.mkdirSync(binding.workspaceParent, { recursive: true });
  fs.mkdirSync(path.join(binding.stateDir, 'edits'), { recursive: true });
  fs.writeFileSync(path.join(binding.stateDir, 'state.json'), JSON.stringify({
    schema: 1, migration: null, skills: [...names].sort(),
  }, null, 2));
  await world.seedLegacyPool(binding.repositoryDir, Object.fromEntries(names.map(name => [
    name, domainSkillMd(name, `# ${name} baseline`),
  ])));
  await migration().prepareOrResume({ migrationId, binding, domainParent });
  await migration().cutover({ binding, migrationId });
  if (options.enableWrites === true) await migration().enableWrites({ binding, migrationId });

  return {
    root, binding, domainParent, migrationId, audit, events, source, refs, registry, migration,
    service, writer, migrationRecord, editRecord, importRecord, member, domainStore, world,
  };
}
export type ModuleFixture = Awaited<ReturnType<typeof createModuleFixture>>;
