/** Phase 2336 Step F-4: read-only cutover, recovery and pre-write rollback. */
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noopAuditLog } from '../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import {
  createSkillDomainMigration,
  createSkillDomainRegistry,
  createSkillVersions,
  DomainRegistryError,
  openSkillDomain,
  SkillDomainMigrationError,
  type PoolFenceDependencies,
  type SkillDomainMigrationRecord,
  type SkillPoolBinding,
  type SkillVersions,
} from '../../src/foundation/skill-system/index.js';
import { readFixedSkill } from '../../src/foundation/skill-system/fixed-read.js';
import { createSkillVersionRefStore } from '../../src/foundation/skill-system/version-ref.js';
import { createVersionStore } from '../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const MIGRATION_ID = 'f4-isolated-migration';
const TEST_TIMEOUT_MS = 90_000;
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const defaultDeps: PoolFenceDependencies = { fsFactory, audit: noopAuditLog };
const skillContent = '---\nname: alpha\ndescription: migrated alpha\n---\n# alpha fixed body\n';

describe.skipIf(!gitAvailable)('Phase 2337 integration: domain cutover with real VersionStore', () => {
  let root: string;
  let binding: SkillPoolBinding;
  let domainParent: string;
  let legacy: SkillVersions;
  let oldVersion: string;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-domain-cutover-');
    const clawspace = path.join(root, 'clawspace');
    binding = {
      repositoryDir: path.join(clawspace, 'dispatch-skills'),
      workspaceParent: path.join(clawspace, '.dispatch-workspaces'),
      stateDir: path.join(clawspace, '.dispatch-version-state'),
      routingDir: path.join(clawspace, '.dispatch-pool-routing'),
    };
    domainParent = path.join(root, 'authorized-domains');
    const source = path.join(root, 'source');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), skillContent);
    legacy = await createSkillVersions({ ...binding, fsFactory, audit: noopAuditLog });
    const imported = await legacy.importSkill({
      name: 'alpha', source, operationId: 'f4-fixture-import',
      basis: { actor: 'f4-test', reason: 'seed legacy pool', sourceRefs: ['fixture:f4'] },
    });
    if (imported.kind !== 'published') throw new Error(`legacy import failed: ${imported.kind}`);
    oldVersion = imported.version;
  });

  afterEach(async () => {
    await cleanupTempDir(root);
  });

  function migration(deps: PoolFenceDependencies = defaultDeps) {
    return createSkillDomainMigration(deps);
  }

  function prepare() {
    return migration().prepareOrResume({ migrationId: MIGRATION_ID, binding, domainParent });
  }

  function refs() {
    return createSkillVersionRefStore({
      routingDir: binding.routingDir,
      legacyRepositoryDir: binding.repositoryDir,
      fsFactory,
      audit: noopAuditLog,
    });
  }

  function registry() {
    return createSkillDomainRegistry({ routingDir: binding.routingDir, fsFactory, audit: noopAuditLog });
  }

  function readRecord(): SkillDomainMigrationRecord {
    return JSON.parse(fs.readFileSync(
      path.join(binding.routingDir, 'migrations', `${MIGRATION_ID}.domain.json`), 'utf8',
    )) as SkillDomainMigrationRecord;
  }

  async function domainHistory(record: SkillDomainMigrationRecord) {
    const member = record.members[0];
    if (member.repositoryId === undefined) throw new Error('missing domain identity');
    const domain = await openSkillDomain({ domainParent, fsFactory, audit: noopAuditLog }, {
      poolId: record.poolId,
      domainId: member.domainId,
      expectedRepositoryId: member.repositoryId,
      create: false,
    });
    return domain.store.history('content');
  }

  it('cuts over new reads, archives old raw/export, keeps history and never opens writes', async () => {
    const selected = await legacy.readPublished('alpha');
    const oldStore = await createVersionStore({
      repositoryDir: binding.repositoryDir,
      workspaceParent: binding.workspaceParent,
      fs: fsFactory(binding.repositoryDir),
      audit: noopAuditLog,
      openMode: 'existing',
    });
    let signalExported!: () => void;
    const exported = new Promise<void>(resolve => { signalExported = resolve; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
    let intercepted = false;
    const gatedFsFactory = (baseDir: string): FileSystem => {
      const inner = fsFactory(baseDir);
      return new Proxy(inner, {
        get(object, property, receiver) {
          const value = Reflect.get(object, property, receiver) as unknown;
          if (property !== 'read' || typeof value !== 'function') return value;
          return async (relative: string) => {
            if (!intercepted && baseDir.includes(`${path.sep}tmp${path.sep}fixed-read-`)
                && relative === 'alpha/SKILL.md') {
              intercepted = true;
              signalExported();
              await readGate;
            }
            return value.apply(object, [relative]) as string;
          };
        },
      });
    };
    const startedRead = readFixedSkill({
      source: 'legacy', version: selected.sourceVersion, prefix: 'alpha', repositoryDir: binding.repositoryDir,
    }, {
      routingDir: binding.routingDir,
      workspaceParent: binding.workspaceParent,
      fsFactory: gatedFsFactory,
      audit: noopAuditLog,
      legacyStore: oldStore,
    });
    await exported;

    await prepare();
    const cutover = await migration().cutover({ binding, migrationId: MIGRATION_ID });
    releaseRead();
    await expect(startedRead).resolves.toBe(skillContent);
    expect(fs.readdirSync(path.join(binding.routingDir, 'tmp'))).toEqual([]);

    expect(cutover.state).toBe('cutover_read');
    expect(cutover.cutoverEvidence?.viewId).toEqual(expect.any(String));
    expect(cutover.members[0].versionBindingId).toEqual(expect.any(String));
    expect(fs.lstatSync(binding.repositoryDir).isFile()).toBe(true);
    expect(fs.lstatSync(binding.workspaceParent).isFile()).toBe(true);
    expect(fs.lstatSync(binding.stateDir).isFile()).toBe(true);

    const routed = await createSkillVersions({ ...binding, fsFactory, audit: noopAuditLog });
    const current = await routed.readPublished('alpha');
    expect(current.sourceVersion).toMatch(/^skill-version-v1\./);
    await expect(routed.loadPublished('alpha')).resolves.toBe(skillContent);
    await expect(routed.formatPublishedForContext()).resolves.toContain('alpha: migrated alpha');
    const history = await routed.skillHistory('alpha');
    expect(history).toHaveLength(1);
    expect(history[0].basis).toMatchObject({
      actor: 'skill-domain-migration',
      sourceRefs: [cutover.frozen?.version],
    });

    const oldExport = path.join(root, 'old-raw-export');
    await routed.exportSkillVersion({ name: 'alpha', version: oldVersion, destination: oldExport });
    expect(fs.readFileSync(path.join(oldExport, 'SKILL.md'), 'utf8')).toBe(skillContent);
    const oldServiceExport = path.join(root, 'old-service-export');
    await legacy.exportSkillVersion({ name: 'alpha', version: oldVersion, destination: oldServiceExport });
    expect(fs.readFileSync(path.join(oldServiceExport, 'SKILL.md'), 'utf8')).toBe(skillContent);
    const tokenExport = path.join(root, 'token-export');
    await routed.exportSkillVersion({ name: 'alpha', version: current.sourceVersion, destination: tokenExport });
    expect(fs.readFileSync(path.join(tokenExport, 'SKILL.md'), 'utf8')).toBe(skillContent);

    const stateBefore = fs.readFileSync(path.join(cutover.legacy.stateArchive, 'state.json'), 'utf8');
    await expect(routed.beginEdit({
      skillName: 'alpha', requestId: 'writes-still-disabled',
      basis: { actor: 'f4-test', reason: 'must not write', sourceRefs: [] },
    })).rejects.toThrow('writes remain disabled');
    expect(fs.readFileSync(path.join(cutover.legacy.stateArchive, 'state.json'), 'utf8')).toBe(stateBefore);
    expect(fs.existsSync(path.join(cutover.legacy.stateArchive, 'edits', 'writes-still-disabled'))).toBe(false);
    expect(await migration().cutover({ binding, migrationId: MIGRATION_ID })).toEqual(cutover);
    expect((await migration().status({ binding, migrationId: MIGRATION_ID })).record.state).toBe('cutover_read');
  }, TEST_TIMEOUT_MS);

});
