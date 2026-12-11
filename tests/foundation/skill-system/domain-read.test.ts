/**
 * Phase 2336 Step D：固定导出读取、持久版本绑定与旧档案零写路由。
 * 全部资源均为临时隔离副本；不创建 PoolView，不操作真实池。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillDomainRegistry,
  createSkillVersions,
  SkillVersionError,
  type PoolId,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import {
  createSkillVersionRefStore,
  type FixedReadSelection,
} from '../../../src/foundation/skill-system/version-ref.js';
import {
  readFixedSkill,
  type FixedReadDependencies,
  type FixedReadStore,
} from '../../../src/foundation/skill-system/fixed-read.js';
import {
  createVersionStore,
  VersionStoreError,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { treeFact } from '../version-store/suite/helpers/repository-fixture.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const audit = () => makeAudit().audit;
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const SKILL_MD = (body: string): string => `---\nname: alpha\ndescription: alpha desc\n---\n${body}`;
const basis = JSON.stringify({ actor: 'domain-read-test', reason: 'fixture', sourceRefs: [] });

describe.skipIf(!gitAvailable)('SkillVersions Phase 2336 Step D fixed/domain/archive reads', () => {
  let tempDir: string;
  let repositoryDir: string;
  let workspaceParent: string;
  let stateDir: string;
  let routingDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('skill-domain-read-');
    repositoryDir = path.join(tempDir, 'pool');
    workspaceParent = path.join(tempDir, 'workspaces');
    stateDir = path.join(tempDir, 'state');
    routingDir = path.join(tempDir, '.dispatch-pool-routing');
    fs.mkdirSync(path.join(repositoryDir, 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(repositoryDir, 'alpha', 'SKILL.md'), SKILL_MD('# legacy published\n'));
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  function makeService(repo = repositoryDir): Promise<SkillVersions> {
    return createSkillVersions({
      repositoryDir: repo,
      workspaceParent,
      stateDir,
      routingDir,
      fsFactory,
      audit: audit(),
    });
  }

  function refs() {
    return createSkillVersionRefStore({
      routingDir,
      legacyRepositoryDir: repositoryDir,
      fsFactory,
      audit: audit(),
    });
  }

  function domains() {
    return createSkillDomainRegistry({ routingDir, fsFactory, audit: audit() });
  }

  async function makeDomain(name: string, body: string): Promise<{
    repositoryDir: string; version: VersionId;
  }> {
    const domainRepository = path.join(tempDir, `domain-${name}`);
    const domainWorkspaces = path.join(tempDir, `domain-${name}-workspaces`);
    fs.mkdirSync(domainRepository, { recursive: true });
    const store = await createVersionStore({
      repositoryDir: domainRepository,
      workspaceParent: domainWorkspaces,
      fs: fsFactory(domainRepository),
      audit: audit(),
      openMode: 'create-if-absent',
    });
    const head = await store.readPublished();
    const workspace = await store.begin({ operationId: `begin-${name}`, base: head });
    fs.mkdirSync(path.join(workspace.path, 'content'), { recursive: true });
    fs.writeFileSync(path.join(workspace.path, 'content', 'SKILL.md'), SKILL_MD(body));
    const candidate = await store.save({
      workspaceId: workspace.id,
      operationId: `save-${name}`,
      message: `domain ${name}`,
    });
    const published = await store.publish({
      operationId: `publish-${name}`,
      candidate,
      prefix: 'content',
      expectedPathRevision: null,
      metadata: basis,
    });
    if (published.kind !== 'published') throw new Error(`domain fixture did not publish: ${published.kind}`);
    return { repositoryDir: domainRepository, version: published.version };
  }

  it('污染共享 projection 不影响正文或摘要，固定导出按次隔离并清理', async () => {
    const service = await makeService();
    const selected = await service.readPublished('alpha');
    expect(selected).toEqual({ name: 'alpha', sourceVersion: selected.sourceVersion });
    expect(Object.keys(selected)).toEqual(['name', 'sourceVersion']);

    const projectionFile = path.join(stateDir, 'projection', 'alpha', 'SKILL.md');
    fs.writeFileSync(projectionFile, SKILL_MD('# PROJECTION POISON\n'));
    expect(await service.loadPublished('alpha')).toBe(SKILL_MD('# legacy published\n'));
    expect(await service.formatPublishedForContext()).not.toContain('PROJECTION POISON');
    // 旧投影原件不删除；它只是不再被公开固定读取消费。
    expect(fs.readFileSync(projectionFile, 'utf8')).toContain('PROJECTION POISON');

    const destination = path.join(tempDir, 'raw-export');
    await service.exportSkillVersion({
      name: 'alpha', version: selected.sourceVersion, destination,
    });
    expect(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe(SKILL_MD('# legacy published\n'));
    expect(fs.readdirSync(path.join(routingDir, 'tmp')).filter(name => name.startsWith('fixed-read-'))).toEqual([]);
    expect(fs.existsSync(path.join(routingDir, 'version-refs.json'))).toBe(false);
  });

  it('archive 的 read/load/history/export 全走只读入口且源库 treeFact 不变', async () => {
    const legacy = await makeService();
    const selected = await legacy.readPublished('alpha');
    const originalRepositoryDir = fs.realpathSync(repositoryDir);
    const archiveDir = path.join(tempDir, 'preserved-archive');
    fs.renameSync(repositoryDir, archiveDir);
    await refs().bindPoolRoute({
      source: 'archive',
      poolId: 'pool-archive' as PoolId,
      repositoryDir: archiveDir,
      originalRepositoryDir,
    });
    const before = treeFact(archiveDir);

    const archived = await makeService();
    expect((await archived.readPublished('alpha')).sourceVersion).toBe(selected.sourceVersion);
    expect(await archived.loadPublished('alpha')).toBe(SKILL_MD('# legacy published\n'));
    expect(await archived.formatPublishedForContext()).toContain('alpha');
    expect((await archived.skillHistory('alpha')).some(entry => entry.version === selected.sourceVersion)).toBe(true);
    const destination = path.join(tempDir, 'archive-export');
    await archived.exportSkillVersion({ name: 'alpha', version: selected.sourceVersion, destination });
    expect(fs.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe(SKILL_MD('# legacy published\n'));
    expect(treeFact(archiveDir)).toBe(before);
  });

  it('domain raw/token 均回查；未登记、错绑和篡改 fail-closed', async () => {
    const legacyService = await makeService();
    const legacySelected = await legacyService.readPublished('alpha');
    const registry = domains();
    const initialized = await registry.initialize();
    const member = await registry.prepareMember({ name: 'alpha', requestId: 'prepare', expectedEpoch: 0 });
    await registry.activateMember({ skillId: member.skillId, requestId: 'activate', expectedEpoch: 1 });
    const domain = await makeDomain('one', '# domain one\n');
    const originalRepositoryDir = fs.realpathSync(repositoryDir);
    const legacyArchiveDir = path.join(tempDir, 'domain-legacy-archive');
    await refs().bindPoolRoute({
      source: 'domain', poolId: initialized.poolId, repositoryDir,
      originalRepositoryDir, archiveRepositoryDir: legacyArchiveDir,
    });
    await refs().bindDomainVersion({
      poolId: initialized.poolId,
      skillId: member.skillId,
      name: 'alpha',
      domainId: member.domainId,
      version: domain.version,
      repositoryDir: domain.repositoryDir,
    });

    const service = await makeService();
    const published = await service.readPublished('alpha');
    expect(published.sourceVersion).toMatch(/^skill-version-v1\./);
    expect(await service.loadPublished('alpha')).toBe(SKILL_MD('# domain one\n'));
    const tokenDestination = path.join(tempDir, 'token-export');
    await service.exportSkillVersion({ name: 'alpha', version: published.sourceVersion, destination: tokenDestination });
    expect(fs.readFileSync(path.join(tokenDestination, 'SKILL.md'), 'utf8')).toBe(SKILL_MD('# domain one\n'));

    const rawDestination = path.join(tempDir, 'domain-raw-export');
    await service.exportSkillVersion({ name: 'alpha', version: domain.version as string, destination: rawDestination });
    expect(fs.readFileSync(path.join(rawDestination, 'SKILL.md'), 'utf8')).toBe(SKILL_MD('# domain one\n'));
    fs.renameSync(repositoryDir, legacyArchiveDir);
    const legacyArchiveBefore = treeFact(legacyArchiveDir);
    const archivedRawDestination = path.join(tempDir, 'pre-domain-archive-raw-export');
    await service.exportSkillVersion({
      name: 'alpha', version: legacySelected.sourceVersion, destination: archivedRawDestination,
    });
    expect(fs.readFileSync(path.join(archivedRawDestination, 'SKILL.md'), 'utf8')).toBe(SKILL_MD('# legacy published\n'));
    expect(treeFact(legacyArchiveDir)).toBe(legacyArchiveBefore);
    expect((await service.skillHistory('alpha'))[0].version).toBe(published.sourceVersion);

    const tokenPayload = JSON.parse(Buffer.from(
      published.sourceVersion.slice('skill-version-v1.'.length), 'base64url',
    ).toString('utf8')) as Record<string, unknown>;
    const forge = (changes: Record<string, unknown>): string => 'skill-version-v1.' + Buffer.from(JSON.stringify({
      ...tokenPayload, ...changes,
    })).toString('base64url');
    for (const reference of [
      forge({ bindingId: 'binding-unregistered' }),
      forge({ domainId: 'domain-wrong' }),
      forge({ version: 'version-tampered' }),
      published.sourceVersion.slice(0, -1) + (published.sourceVersion.endsWith('A') ? 'B' : 'A'),
    ]) {
      await expect(service.exportSkillVersion({
        name: 'alpha', version: reference, destination: path.join(tempDir, 'rejected-export'),
      })).rejects.toMatchObject({ kind: 'invalid_argument' });
    }
    await expect(service.exportSkillVersion({
      name: 'other', version: published.sourceVersion, destination: path.join(tempDir, 'wrong-name'),
    })).rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(makeDomain('unbound', '# unbound\n').then(async unbound => {
      const record = JSON.parse(fs.readFileSync(path.join(routingDir, 'version-refs.json'), 'utf8')) as {
        bindings: unknown[];
      };
      record.bindings = [];
      fs.writeFileSync(path.join(routingDir, 'version-refs.json'), JSON.stringify(record));
      return service.exportSkillVersion({
        name: 'alpha', version: unbound.version as string, destination: path.join(tempDir, 'unbound'),
      });
    })).rejects.toThrow();
  });

  it('同名重建获得新世代， retired 旧 token 仍只读旧域而不指向新内容', async () => {
    await makeService();
    const registry = domains();
    const initialized = await registry.initialize();
    const original = await registry.prepareMember({ name: 'alpha', requestId: 'p1', expectedEpoch: 0 });
    await registry.activateMember({ skillId: original.skillId, requestId: 'a1', expectedEpoch: 1 });
    const oldDomain = await makeDomain('old', '# old generation\n');
    await refs().bindPoolRoute({ source: 'domain', poolId: initialized.poolId, repositoryDir });
    await refs().bindDomainVersion({
      poolId: initialized.poolId, skillId: original.skillId, name: 'alpha',
      domainId: original.domainId, version: oldDomain.version, repositoryDir: oldDomain.repositoryDir,
    });
    const service = await makeService();
    const oldToken = (await service.readPublished('alpha')).sourceVersion;

    await registry.retireMember({ skillId: original.skillId, requestId: 'r1', expectedEpoch: 2 });
    const replacement = await registry.prepareMember({ name: 'alpha', requestId: 'p2', expectedEpoch: 3 });
    await registry.activateMember({ skillId: replacement.skillId, requestId: 'a2', expectedEpoch: 4 });
    const newDomain = await makeDomain('new', '# new generation\n');
    await refs().bindDomainVersion({
      poolId: initialized.poolId, skillId: replacement.skillId, name: 'alpha',
      domainId: replacement.domainId, version: newDomain.version, repositoryDir: newDomain.repositoryDir,
    });

    const newToken = (await service.readPublished('alpha')).sourceVersion;
    expect(newToken).not.toBe(oldToken);
    expect(await service.loadPublished('alpha')).toBe(SKILL_MD('# new generation\n'));
    const oldDestination = path.join(tempDir, 'old-generation-export');
    await service.exportSkillVersion({ name: 'alpha', version: oldToken, destination: oldDestination });
    expect(fs.readFileSync(path.join(oldDestination, 'SKILL.md'), 'utf8')).toBe(SKILL_MD('# old generation\n'));
  });
});

describe('fixed-read failure causes', () => {
  let tempDir: string;
  let routingDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('fixed-read-failure-');
    routingDir = path.join(tempDir, 'routing');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  const selection: FixedReadSelection = {
    source: 'legacy', version: 'raw-version' as VersionId,
    prefix: 'alpha', repositoryDir: '/unused',
  };

  function storeWithExport(exportVersion: FixedReadStore['exportVersion']): VersionStore {
    return { exportVersion } as unknown as VersionStore;
  }

  function deps(store: VersionStore, customFsFactory?: (baseDir: string) => FileSystem): FixedReadDependencies {
    return {
      routingDir,
      workspaceParent: path.join(tempDir, 'workspaces'),
      fsFactory: customFsFactory ?? fsFactory,
      audit: audit(),
      legacyStore: store,
    };
  }

  it('导出失败保留原 VersionStoreError cause', async () => {
    const failure = new VersionStoreError('backend_failure', 'injected fixed export failure', {
      context: { stage: 'export', evidence: ['export-evidence'], commit: { kind: 'not_applied' } },
    });
    const error = await readFixedSkill(selection, deps(storeWithExport(async () => { throw failure; })))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect((error as SkillVersionError).cause).toBe(failure);
  });

  it('已选前缀的 SKILL.md 读取失败保留解析原 cause', async () => {
    const store = storeWithExport(async (_version, _prefix, destination) => {
      fs.mkdirSync(destination, { recursive: true });
    });
    const error = await readFixedSkill(selection, deps(store)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect((error as SkillVersionError).kind).toBe('store_error');
    expect((error as SkillVersionError).cause).toMatchObject({ name: 'FileNotFoundError' });
    expect((error as SkillVersionError).message).toContain('prefix "alpha" exists');
  });

  it('清理失败不伪装成功，保留 cleanup cause 与残留路径证据', async () => {
    const cleanupFailure = new Error('injected fixed-read cleanup failure');
    const customFsFactory = (baseDir: string): FileSystem => {
      const backend = fsFactory(baseDir);
      return new Proxy(backend, {
        get(target, key) {
          if (key === 'removeDir' && baseDir === routingDir) {
            return async (rel: string) => {
              if (rel.startsWith('tmp/fixed-read-')) throw cleanupFailure;
              return target.removeDir(rel);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const store = storeWithExport(async (_version, _prefix, destination) => {
      fs.mkdirSync(destination, { recursive: true });
      fs.writeFileSync(path.join(destination, 'SKILL.md'), SKILL_MD('# fixed\n'));
    });
    const error = await readFixedSkill(selection, deps(store, customFsFactory)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect((error as SkillVersionError).cause).toBe(cleanupFailure);
    expect((error as SkillVersionError).evidence[0]).toContain('fixed-read-');
    expect(fs.existsSync((error as SkillVersionError).evidence[0])).toBe(true);
  });

  it('导出与清理同时失败时仍以导出原因为 cause，并记录 cleanup 证据', async () => {
    const exportFailure = new Error('primary export failure');
    const cleanupFailure = new Error('secondary cleanup failure');
    const customFsFactory = (baseDir: string): FileSystem => {
      const backend = fsFactory(baseDir);
      return new Proxy(backend, {
        get(target, key) {
          if (key === 'removeDir' && baseDir === routingDir) return async () => { throw cleanupFailure; };
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const error = await readFixedSkill(selection, deps(
      storeWithExport(async () => { throw exportFailure; }), customFsFactory,
    )).catch((caught: unknown) => caught);
    expect((error as SkillVersionError).cause).toBe(exportFailure);
    expect((error as SkillVersionError).message).toContain('secondary cleanup failure');
    expect((error as SkillVersionError).evidence.join('\n')).toContain('secondary cleanup failure');
  });
});
