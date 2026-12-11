/**
 * Phase 2336 Step F-1b：新协议状态只写独立路由根，旧协议状态树保持零变化。
 */

import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  createSkillDomainRegistry,
  createSkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import { createSkillVersionRefStore } from '../../../src/foundation/skill-system/version-ref.js';
import {
  createVersionStore,
  type VersionId,
} from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import { treeFact } from '../version-store/suite/helpers/repository-fixture.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const audit = () => makeAudit().audit;
const skillMd = (body: string): string => `---\nname: alpha\ndescription: alpha desc\n---\n${body}`;
const basis = JSON.stringify({ actor: 'routing-root-test', reason: 'fixture', sourceRefs: [] });
const DOMAIN_ROUTING_ROOT_TEST_TIMEOUT_MS = 30_000;

describe.skipIf(!gitAvailable)('Phase 2336 Step F-1b domain routing root', () => {
  let tempDir: string;
  let repositoryDir: string;
  let workspaceParent: string;
  let stateDir: string;
  let routingDir: string;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('skill-domain-routing-root-');
    repositoryDir = path.join(tempDir, 'pool');
    workspaceParent = path.join(tempDir, 'workspaces');
    stateDir = path.join(tempDir, '.dispatch-version-state');
    routingDir = path.join(tempDir, '.dispatch-pool-routing');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  it('registry、PoolView、version-ref 与固定读取均不改变旧 stateDir 的字节、列表或 mtime', async () => {
    fs.mkdirSync(path.join(repositoryDir, 'alpha'), { recursive: true });
    fs.writeFileSync(path.join(repositoryDir, 'alpha', 'SKILL.md'), skillMd('# legacy\n'));
    const service = await createSkillVersions({
      repositoryDir,
      workspaceParent,
      stateDir,
      routingDir,
      fsFactory,
      audit: audit(),
    });

    const domainRepository = path.join(tempDir, 'domain-alpha');
    fs.mkdirSync(domainRepository, { recursive: true });
    const domainStore = await createVersionStore({
      repositoryDir: domainRepository,
      workspaceParent: path.join(tempDir, 'domain-workspaces'),
      fs: fsFactory(domainRepository),
      audit: audit(),
      openMode: 'create-if-absent',
    });
    const workspace = await domainStore.begin({
      operationId: 'routing-root-domain-begin',
      base: await domainStore.readPublished(),
    });
    fs.mkdirSync(path.join(workspace.path, 'content'), { recursive: true });
    fs.writeFileSync(path.join(workspace.path, 'content', 'SKILL.md'), skillMd('# domain\n'));
    const candidate = await domainStore.save({
      workspaceId: workspace.id,
      operationId: 'routing-root-domain-save',
      message: 'routing root domain fixture',
    });
    const published = await domainStore.publish({
      operationId: 'routing-root-domain-publish',
      candidate,
      prefix: 'content',
      expectedPathRevision: null,
      metadata: basis,
    });
    if (published.kind !== 'published') throw new Error(`domain fixture did not publish: ${published.kind}`);
    const domainVersion: VersionId = published.version;

    const initialLegacyFact = treeFact(stateDir);
    async function withoutLegacyStateWrites<T>(operation: () => Promise<T>): Promise<T> {
      const before = treeFact(stateDir);
      expect(before).toBe(initialLegacyFact);
      const result = await operation();
      expect(treeFact(stateDir)).toBe(before);
      return result;
    }

    const registry = createSkillDomainRegistry({ routingDir, fsFactory, audit: audit() });
    const initialized = await withoutLegacyStateWrites(() => registry.initialize());
    const registryFile = path.join(routingDir, 'domains.json');
    expect(fs.existsSync(registryFile)).toBe(true);
    expect(fs.readdirSync(path.join(routingDir, 'state-lock-observations')).length).toBeGreaterThan(0);

    const member = await withoutLegacyStateWrites(() => registry.prepareMember({
      name: 'alpha', requestId: 'routing-root-prepare', expectedEpoch: initialized.epoch,
    }));
    expect(JSON.parse(fs.readFileSync(registryFile, 'utf8'))).toMatchObject({
      epoch: 1,
      members: [{ skillId: member.skillId, domainId: member.domainId, state: 'preparing' }],
    });

    const view = await withoutLegacyStateWrites(() => registry.advanceView({
      requestId: 'routing-root-view',
      expectedEpoch: 1,
      activate: [member.skillId],
      versions: [{ skillId: member.skillId, version: domainVersion }],
    }));
    expect(view.members).toEqual([{
      skillId: member.skillId,
      name: 'alpha',
      domainId: member.domainId,
      version: domainVersion,
    }]);
    expect(JSON.parse(fs.readFileSync(registryFile, 'utf8'))).toMatchObject({
      epoch: 2,
      currentView: { viewId: view.viewId, epoch: 2 },
    });

    await withoutLegacyStateWrites(async () => {
      const refs = createSkillVersionRefStore({
        routingDir,
        legacyRepositoryDir: repositoryDir,
        fsFactory,
        audit: audit(),
      });
      await refs.bindPoolRoute({ source: 'domain', poolId: initialized.poolId, repositoryDir });
      await refs.bindDomainVersion({
        poolId: initialized.poolId,
        skillId: member.skillId,
        name: member.name,
        domainId: member.domainId,
        version: domainVersion,
        repositoryDir: domainRepository,
      });
      expect(await service.loadPublished('alpha')).toBe(skillMd('# domain\n'));
    });
    expect(fs.existsSync(path.join(routingDir, 'version-refs.json'))).toBe(true);
    expect(fs.existsSync(path.join(routingDir, 'tmp'))).toBe(true);
    expect(fs.readdirSync(path.join(routingDir, 'tmp')).filter(name => name.startsWith('fixed-read-'))).toEqual([]);
  }, DOMAIN_ROUTING_ROOT_TEST_TIMEOUT_MS);
});
