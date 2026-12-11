/** Isolated real-Git fixtures for Phase 2336 Step G. Never targets a deployment pool. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { noopAuditLog, type AuditLog } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import {
  createSkillDomainMigration,
  createSkillDomainRegistry,
  createSkillVersions,
  openSkillDomain,
  planSkillDomain,
  type PoolFenceDependencies,
  type SkillBasis,
  type SkillDomainMigrationRecord,
  type SkillPoolBinding,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import { createSkillDomainWriter, type DomainImportRecord, type SkillDomainWriter } from '../../../src/foundation/skill-system/domain-write.js';
import type { DomainSkillEditRecord } from '../../../src/foundation/skill-system/edit-store.js';
import { createSkillVersionRefStore } from '../../../src/foundation/skill-system/version-ref.js';
import { inspectVersionRepository, type VersionStore } from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir } from '../../utils/temp.js';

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

export async function createDomainWriteFixture(options: {
  root?: string;
  names?: readonly string[];
  enableWrites?: boolean;
  migrationId?: string;
  legacyCancelledEdit?: boolean;
} = {}) {
  const root = options.root ?? await createTrackedTempDir('skill-domain-write-');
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
  let sourceCounter = 0;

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
    const deps: PoolFenceDependencies = {
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
    };
    return createSkillDomainMigration(deps);
  }

  function service(overrides: DomainServiceOverrides = {}): Promise<SkillVersions> {
    return createSkillVersions({
      ...binding,
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
    });
  }

  function writer(overrides: DomainServiceOverrides = {}): SkillDomainWriter {
    return createSkillDomainWriter({
      binding,
      fsFactory: overrides.fsFactory ?? domainFsFactory,
      audit: overrides.audit ?? audit,
      versionRefs: refs(overrides),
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
        ? matches.filter(item => item.state === 'active')
        : matches;
      if (selected.length !== 1) throw new Error(`expected one selected ${name} generation, got ${selected.length}`);
      return selected[0];
    });
  }

  async function domainStore(name: string, skillId?: string): Promise<VersionStore> {
    const [selected, migrationFacts] = await Promise.all([member(name, skillId), registry().snapshot()]);
    const paths = planSkillDomain(domainParent, migrationFacts.poolId, selected.domainId);
    const inspection = await inspectVersionRepository({
      repositoryDir: paths.repositoryDir, fs: domainFsFactory(paths.repositoryDir),
    });
    if (inspection.kind !== 'ready') throw new Error(`domain ${name} is ${inspection.kind}`);
    return (await openSkillDomain({ domainParent, fsFactory: domainFsFactory, audit: noopAuditLog }, {
      poolId: migrationFacts.poolId,
      domainId: selected.domainId,
      expectedRepositoryId: inspection.repositoryId,
      create: false,
    })).store;
  }

  const legacy = await service();
  for (const name of options.names ?? ['alpha']) {
    const result = await legacy.importSkill({
      name,
      source: source(name, `# ${name} baseline`),
      operationId: `step-g-legacy-${name}`,
      basis: domainBasis,
    });
    if (result.kind !== 'published') throw new Error(`legacy fixture import ${name}: ${result.kind}`);
  }
  if (options.legacyCancelledEdit === true) {
    const name = (options.names ?? ['alpha'])[0];
    const edit = await legacy.beginEdit({ skillName: name, requestId: `step-g-legacy-${name}`, basis: domainBasis });
    await legacy.cancelEdit(edit.editId);
  }
  await migration().prepareOrResume({ migrationId, binding, domainParent });
  await migration().cutover({ binding, migrationId });
  if (options.enableWrites === true) await migration().enableWrites({ binding, migrationId });

  return {
    root,
    binding,
    domainParent,
    migrationId,
    audit,
    events,
    source,
    refs,
    registry,
    migration,
    service,
    writer,
    migrationRecord,
    editRecord,
    importRecord,
    member,
    domainStore,
  };
}

export type DomainWriteFixture = Awaited<ReturnType<typeof createDomainWriteFixture>>;
