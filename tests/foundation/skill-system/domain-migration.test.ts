/**
 * Phase 2336 Step F-3: isolated temporary pools only. No cutover, token or real deployment.
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { noopAuditLog } from '../../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillDomainMigration,
  createSkillDomainRegistry,
  openSkillDomain,
  planSkillDomain,
  SkillDomainMigrationError,
  type PoolFenceDependencies,
  type SkillDomainBaselineMapping,
  type SkillDomainMigrationRecord,
  type SkillDomainMigrationState,
  type SkillPoolBinding,
} from '../../../src/foundation/skill-system/index.js';
import type { DomainId, PoolId } from '../../../src/foundation/skill-system/domain-types.js';
import { createSkillVersionRefStore } from '../../../src/foundation/skill-system/version-ref.js';
import {
  createVersionStore,
  inspectVersionRepository,
  openVersionStoreArchive,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const MIGRATION_ID = 'f3-isolated-migration';
// Real Git crash matrices also run in the directory-wide fast regression.
const TEST_TIMEOUT_MS = 60_000;
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const defaultDeps: PoolFenceDependencies = { fsFactory, audit: noopAuditLog };

function contentFact(root: string): string {
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fs.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mode & 0o7777}`);
      for (const name of fs.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else if (stat.isSymbolicLink()) {
      lines.push(`l:${rel}:${stat.mode & 0o7777}:${fs.readlinkSync(abs)}`);
    } else {
      const bytes = fs.readFileSync(abs);
      lines.push(`f:${rel}:${stat.mode & 0o7777}:${createHash('sha256').update(bytes).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

function inputFor(binding: SkillPoolBinding, domainParent: string) {
  return { migrationId: MIGRATION_ID, binding, domainParent };
}

function migrationPath(binding: SkillPoolBinding): string {
  return path.join(binding.routingDir, 'migrations', `${MIGRATION_ID}.domain.json`);
}

function readRecord(binding: SkillPoolBinding): SkillDomainMigrationRecord {
  return JSON.parse(fs.readFileSync(migrationPath(binding), 'utf8')) as SkillDomainMigrationRecord;
}

describe.skipIf(!gitAvailable)('Phase 2336 Step F-3 domain migration', () => {
  let root: string;
  let clawspace: string;
  let binding: SkillPoolBinding;
  let domainParent: string;
  let legacyStore: VersionStore;
  let frozenHead: VersionId;
  let legacyRepositoryId: string;

  beforeEach(async () => {
    root = await createTrackedTempDir('skill-domain-migration-');
    clawspace = path.join(root, 'clawspace');
    binding = {
      repositoryDir: path.join(clawspace, 'dispatch-skills'),
      workspaceParent: path.join(clawspace, '.dispatch-workspaces'),
      stateDir: path.join(clawspace, '.dispatch-version-state'),
      routingDir: path.join(clawspace, '.dispatch-pool-routing'),
    };
    domainParent = path.join(root, 'authorized-domains');
  });

  afterEach(async () => {
    await cleanupTempDir(root);
  });

  async function publishLegacy(name: string): Promise<void> {
    const base = await legacyStore.readPublished();
    const workspace = await legacyStore.begin({ operationId: `fixture-begin-${name}`, base });
    const skillDir = path.join(workspace.path, name);
    fs.mkdirSync(path.join(skillDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `---\nname: ${name}\ndescription: fixture ${name}\n---\n# ${name}\n`);
    fs.writeFileSync(path.join(skillDir, 'assets', 'data.bin'), Buffer.from([0, 1, 2, 255]));
    fs.writeFileSync(path.join(skillDir, 'run.sh'), '#!/bin/sh\necho fixture\n', { mode: 0o755 });
    fs.symlinkSync('SKILL.md', path.join(skillDir, 'latest.md'));
    const candidate = await legacyStore.save({
      workspaceId: workspace.id,
      operationId: `fixture-save-${name}`,
      message: `legacy fixture ${name}`,
    });
    const published = await legacyStore.publish({
      operationId: `fixture-publish-${name}`,
      candidate,
      prefix: name,
      expectedPathRevision: null,
      metadata: JSON.stringify({ actor: 'f3-test', reason: 'fixture', sourceRefs: [] }),
    });
    if (published.kind !== 'published') throw new Error(`legacy fixture publish failed: ${published.kind}`);
  }

  async function seedPool(names: readonly string[]): Promise<void> {
    fs.mkdirSync(binding.repositoryDir, { recursive: true });
    fs.mkdirSync(path.join(binding.stateDir, 'edits'), { recursive: true });
    fs.writeFileSync(path.join(binding.stateDir, 'edits', 'preserved.json'), '{"preserved":true}\n');
    legacyStore = await createVersionStore({
      repositoryDir: binding.repositoryDir,
      workspaceParent: binding.workspaceParent,
      fs: fsFactory(binding.repositoryDir),
      audit: noopAuditLog,
      openMode: 'create-if-absent',
    });
    for (const name of names) await publishLegacy(name);
    frozenHead = await legacyStore.readPublished();
    const inspected = await inspectVersionRepository({
      repositoryDir: binding.repositoryDir,
      fs: fsFactory(binding.repositoryDir),
    });
    if (inspected.kind !== 'ready') throw new Error('legacy fixture is not ready');
    legacyRepositoryId = inspected.repositoryId;
  }

  function service(deps: PoolFenceDependencies = defaultDeps) {
    return createSkillDomainMigration(deps);
  }

  async function openBaseline(
    record: SkillDomainMigrationRecord,
    member: SkillDomainBaselineMapping,
  ): Promise<VersionStore> {
    if (member.repositoryId === undefined) throw new Error('mapping lacks repositoryId');
    return (await openSkillDomain({ domainParent, fsFactory, audit: noopAuditLog }, {
      poolId: record.poolId,
      domainId: member.domainId,
      expectedRepositoryId: member.repositoryId,
      create: false,
    })).store;
  }

  async function expectBaselineBytes(
    record: SkillDomainMigrationRecord,
    member: SkillDomainBaselineMapping,
  ): Promise<void> {
    if (member.baselineVersion === undefined) throw new Error('mapping lacks baselineVersion');
    const scratch = path.join(root, 'assertion-scratch', member.name);
    fs.mkdirSync(scratch, { recursive: true });
    const archive = await openVersionStoreArchive({
      repositoryDir: record.legacy.repositoryArchive,
      originalRepositoryDir: record.legacy.repositoryDir,
      fs: fsFactory(record.legacy.repositoryArchive),
      scratchDir: scratch,
      audit: noopAuditLog,
    });
    const store = await openBaseline(record, member);
    const expected = path.join(root, 'assertions', member.name, 'expected');
    const actual = path.join(root, 'assertions', member.name, 'actual');
    await archive.exportVersion(record.frozen?.version as VersionId, member.name, expected);
    await store.exportVersion(member.baselineVersion, 'content', actual);
    expect(contentFact(actual)).toBe(contentFact(expected));
    expect(await store.readPublished()).toBe(member.baselineVersion);
    expect(await store.listPrefixes(member.baselineVersion)).toEqual(['content']);
    expect(await store.history('content')).toHaveLength(1);
  }

  it('freezes one published head, creates exact independent baselines, and leaves the legacy route unchanged', async () => {
    await seedPool(['alpha', 'beta']);
    const refs = createSkillVersionRefStore({
      routingDir: binding.routingDir,
      legacyRepositoryDir: binding.repositoryDir,
      fsFactory,
      audit: noopAuditLog,
    });
    expect(await refs.poolRoute()).toEqual({ source: 'legacy', poolId: null, repositoryDir: binding.repositoryDir });

    const result = await service().prepareOrResume(inputFor(binding, domainParent));

    expect(result.state).toBe('verified');
    expect(result.pendingStep).toBeNull();
    expect(result.frozen).toEqual({ repositoryId: legacyRepositoryId, version: frozenHead, members: ['alpha', 'beta'] });
    expect(result.legacy).toMatchObject({
      repositoryDir: binding.repositoryDir,
      workspaceParent: binding.workspaceParent,
      stateDir: binding.stateDir,
      repositoryArchive: `${binding.repositoryDir}.migration-${MIGRATION_ID}-archive`,
      workspaceArchive: `${binding.workspaceParent}.migration-${MIGRATION_ID}-archive`,
      stateArchive: `${binding.stateDir}.migration-${MIGRATION_ID}-archive`,
      repositoryId: legacyRepositoryId,
    });
    expect(result.drainEvidence?.check).toBe('archive-treeFact-leak-detection');
    expect(result.members.map(member => member.name)).toEqual(['alpha', 'beta']);
    expect(new Set(result.members.map(member => member.domainId)).size).toBe(2);
    for (const member of result.members) {
      expect(member.sourcePrefix).toBe(member.name);
      expect(member.contentPrefix).toBe('content');
      expect(member.baselineVersion).toEqual(expect.any(String));
      expect(member.sourceFact).toBe(member.baselineFact);
      expect(member.repositoryDir).toBe(path.join(domainParent, result.poolId, member.domainId, 'repository'));
      expect(member.workspaceParent).toBe(path.join(domainParent, result.poolId, member.domainId, 'workspaces'));
      await expectBaselineBytes(result, member);
    }
    expect(fs.readFileSync(path.join(result.legacy.stateArchive, 'edits', 'preserved.json'), 'utf8'))
      .toBe('{"preserved":true}\n');
    expect(fs.lstatSync(binding.repositoryDir).isFile()).toBe(true);
    expect(fs.lstatSync(binding.workspaceParent).isFile()).toBe(true);
    expect(fs.lstatSync(binding.stateDir).isFile()).toBe(true);
    expect(await refs.poolRoute()).toEqual({ source: 'legacy', poolId: null, repositoryDir: binding.repositoryDir });
    expect(fs.existsSync(path.join(binding.routingDir, 'version-refs.json'))).toBe(false);
    const registry = await createSkillDomainRegistry({
      routingDir: binding.routingDir, fsFactory, audit: noopAuditLog,
    }).snapshot();
    expect(registry.currentView).toBeUndefined();
    expect(registry.members.map(member => member.state)).toEqual(['preparing', 'preparing']);
    expect(registry.epoch).toBe(result.epoch);
    expect((await service().status({ binding, migrationId: MIGRATION_ID })).fence?.status).toBe('fenced');
    expect(await service().prepareOrResume(inputFor(binding, domainParent))).toEqual(result);
  }, TEST_TIMEOUT_MS);

  function crashingDeps(target: SkillDomainMigrationState): {
    deps: PoolFenceDependencies;
    fired: () => boolean;
  } {
    let fired = false;
    return {
      fired: () => fired,
      deps: {
        audit: noopAuditLog,
        fsFactory(baseDir: string): FileSystem {
          const inner = fsFactory(baseDir);
          if (path.resolve(baseDir) !== path.resolve(binding.routingDir)) return inner;
          return new Proxy(inner, {
            get(object, property, receiver) {
              const value = Reflect.get(object, property, receiver) as unknown;
              if (property !== 'writeAtomic' || typeof value !== 'function') return value;
              return async (relative: string, content: string) => {
                if (relative === `migrations/${MIGRATION_ID}.domain.json`) {
                  const candidate = JSON.parse(content) as SkillDomainMigrationRecord;
                  if (candidate.state === target && candidate.pendingStep === null && !fired) {
                    fired = true;
                    if (target === 'registered') {
                      const receipt = await value.apply(object, [relative, content]) as unknown;
                      throw new Error('injected crash after durable registered record', { cause: receipt });
                    }
                    // The preceding action (including publishRoot) is complete, but its
                    // domain-migration completion receipt is not. Re-entry must reconcile it.
                    throw new Error(`injected crash before ${target} completion receipt`);
                  }
                }
                return value.apply(object, [relative, content]) as unknown;
              };
            },
          });
        },
      },
    };
  }

  it.each([
    'registered', 'fenced', 'drained', 'frozen', 'baselines_ready', 'verified',
  ] as const)('re-enters after a crash at %s without creating a second baseline', async target => {
    await seedPool(['alpha']);
    const crashing = crashingDeps(target);

    await expect(service(crashing.deps).prepareOrResume(inputFor(binding, domainParent)))
      .rejects.toThrow('injected crash');
    expect(crashing.fired()).toBe(true);
    const interrupted = readRecord(binding);
    if (target === 'registered') {
      expect(interrupted).toMatchObject({ state: 'registered', pendingStep: null });
    } else {
      expect(interrupted.pendingStep).toBe(target);
    }

    const resumed = await service().prepareOrResume(inputFor(binding, domainParent));

    expect(resumed.state).toBe('verified');
    expect(resumed.members).toHaveLength(1);
    expect(resumed.members[0].baselineVersion).toEqual(expect.any(String));
    await expectBaselineBytes(resumed, resumed.members[0]);
    const store = await openBaseline(resumed, resumed.members[0]);
    expect(await store.history('content')).toHaveLength(1);
    expect(fs.readdirSync(path.join(domainParent, resumed.poolId))).toHaveLength(1);
    expect(await service().prepareOrResume(inputFor(binding, domainParent))).toEqual(resumed);
  }, TEST_TIMEOUT_MS);

  it('stops on archive/frozen evidence tampering without refreezing or rewriting the record', async () => {
    await seedPool(['alpha']);
    const result = await service().prepareOrResume(inputFor(binding, domainParent));
    const beforeRecord = fs.readFileSync(migrationPath(binding), 'utf8');
    fs.writeFileSync(path.join(result.legacy.repositoryArchive, 'unexpected-writer-leak'), 'leak');

    const status = await service().status({ binding, migrationId: MIGRATION_ID });
    expect(status.fence?.status).toBe('conflict');
    expect(status.fence?.evidence.join('\n')).toContain('repository');
    const failure = await service().prepareOrResume(inputFor(binding, domainParent)).catch(error => error as unknown);
    expect(failure).toBeInstanceOf(SkillDomainMigrationError);
    expect((failure as SkillDomainMigrationError).kind).toBe('conflict');
    expect(fs.readFileSync(migrationPath(binding), 'utf8')).toBe(beforeRecord);
  }, TEST_TIMEOUT_MS);

  it('fails closed on an unsupported frozen prefix and never guesses a member mapping', async () => {
    await seedPool(['Bad']);

    const failure = await service().prepareOrResume(inputFor(binding, domainParent)).catch(error => error as unknown);

    expect(failure).toBeInstanceOf(SkillDomainMigrationError);
    expect((failure as SkillDomainMigrationError).kind).toBe('conflict');
    expect((failure as SkillDomainMigrationError).message).toContain('unsupported skill prefixes');
    expect(readRecord(binding)).toMatchObject({ state: 'drained', pendingStep: 'frozen', members: [] });
    expect(fs.existsSync(domainParent)).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('blocks a duplicate registry generation before fencing any old resource', async () => {
    await seedPool(['alpha']);
    const registry = createSkillDomainRegistry({
      routingDir: binding.routingDir, fsFactory, audit: noopAuditLog,
    });
    await registry.initialize();
    await registry.prepareMember({ name: 'alpha', requestId: 'unrelated', expectedEpoch: 0 });

    const failure = await service().prepareOrResume(inputFor(binding, domainParent)).catch(error => error as unknown);

    expect(failure).toBeInstanceOf(SkillDomainMigrationError);
    expect((failure as SkillDomainMigrationError).kind).toBe('conflict');
    expect(fs.lstatSync(binding.repositoryDir).isDirectory()).toBe(true);
    expect(fs.lstatSync(binding.workspaceParent).isDirectory()).toBe(true);
    expect(fs.lstatSync(binding.stateDir).isDirectory()).toBe(true);
    expect(fs.existsSync(migrationPath(binding))).toBe(false);
  }, TEST_TIMEOUT_MS);

  it('rejects domainParent/path conflicts and same-id input drift', async () => {
    await seedPool(['alpha']);
    const nested = path.join(binding.repositoryDir, 'domains');
    const conflict = await service().prepareOrResume(inputFor(binding, nested)).catch(error => error as unknown);
    expect(conflict).toBeInstanceOf(SkillDomainMigrationError);
    expect((conflict as SkillDomainMigrationError).kind).toBe('conflict');
    expect(fs.lstatSync(binding.repositoryDir).isDirectory()).toBe(true);

    await service().prepareOrResume(inputFor(binding, domainParent));
    const drift = await service().prepareOrResume(inputFor(binding, path.join(root, 'other-domains')))
      .catch(error => error as unknown);
    expect(drift).toBeInstanceOf(SkillDomainMigrationError);
    expect((drift as SkillDomainMigrationError).kind).toBe('conflict');
    expect((drift as SkillDomainMigrationError).message).toContain('different input');
  }, TEST_TIMEOUT_MS);

  it('domain factory derives paths from IDs and revalidates persisted repository identity', async () => {
    const poolId = 'pool-factory-test' as PoolId;
    const domainId = 'domain-factory-test' as DomainId;
    const planned = planSkillDomain(domainParent, poolId, domainId);
    expect(planned).toEqual({
      domainDir: path.join(domainParent, poolId, domainId),
      repositoryDir: path.join(domainParent, poolId, domainId, 'repository'),
      workspaceParent: path.join(domainParent, poolId, domainId, 'workspaces'),
      contentPrefix: 'content',
    });
    expect(() => planSkillDomain(domainParent, poolId, '../escape' as DomainId)).toThrow('invalid skill domain id');
    expect(fs.existsSync(domainParent)).toBe(false);

    const created = await openSkillDomain({ domainParent, fsFactory, audit: noopAuditLog }, {
      poolId, domainId, create: true,
    });
    expect(created.repositoryId).toEqual(expect.any(String));
    const reopened = await openSkillDomain({ domainParent, fsFactory, audit: noopAuditLog }, {
      poolId, domainId, expectedRepositoryId: created.repositoryId, create: false,
    });
    expect(await reopened.store.readPublished()).toBe(await created.store.readPublished());
    await expect(openSkillDomain({ domainParent, fsFactory, audit: noopAuditLog }, {
      poolId, domainId, expectedRepositoryId: 'not-the-persisted-repository', create: false,
    })).rejects.toThrow('identity mismatch');
    await expect(openSkillDomain({ domainParent, fsFactory, audit: noopAuditLog }, {
      poolId, domainId, create: false,
    })).rejects.toThrow('unidentified existing');
  }, TEST_TIMEOUT_MS);
});
