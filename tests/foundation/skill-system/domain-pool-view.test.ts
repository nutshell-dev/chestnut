/**
 * Phase 2336 Step E：PoolView 原子推进与同视图固定读取。
 * 所有池和域均为临时 VersionStore 夹具；不迁移、不写入任何真实池。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillDomainRegistry,
  createSkillVersions,
  DomainRegistryError,
  SkillVersionError,
  type DomainRegistryMember,
  type PoolView,
  type SkillDomainRegistry,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import { createSkillVersionRefStore } from '../../../src/foundation/skill-system/version-ref.js';
import {
  createVersionStore,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const audit = () => makeAudit().audit;
// 真实临时 Git 域在 fast 全目录并发下可能超过默认 15s；不放宽产品/锁等待。
const DOMAIN_POOL_VIEW_TEST_TIMEOUT_MS = 30_000;
const domainIt = (name: string, run: () => Promise<void>): void => {
  it(name, run, DOMAIN_POOL_VIEW_TEST_TIMEOUT_MS);
};
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
const basis = JSON.stringify({ actor: 'pool-view-test', reason: 'fixture', sourceRefs: [] });
const skillMd = (name: string, description: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;

interface DomainFixture {
  name: string;
  repositoryDir: string;
  store: VersionStore;
  version: VersionId | null;
}

describe.skipIf(!gitAvailable)('SkillVersions Phase 2336 Step E PoolView', () => {
  let tempDir: string;
  let repositoryDir: string;
  let workspaceParent: string;
  let stateDir: string;
  let routingDir: string;
  let sequence: number;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('skill-domain-pool-view-');
    repositoryDir = path.join(tempDir, 'pool');
    workspaceParent = path.join(tempDir, 'workspaces');
    stateDir = path.join(tempDir, 'state');
    routingDir = path.join(tempDir, '.dispatch-pool-routing');
    sequence = 0;
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  function domains(): SkillDomainRegistry {
    return createSkillDomainRegistry({ routingDir, fsFactory, audit: audit() });
  }

  function refs() {
    return createSkillVersionRefStore({
      routingDir,
      legacyRepositoryDir: repositoryDir,
      fsFactory,
      audit: audit(),
    });
  }

  function makeService(customFsFactory: (baseDir: string) => FileSystem = fsFactory): Promise<SkillVersions> {
    return createSkillVersions({
      repositoryDir,
      workspaceParent,
      stateDir,
      routingDir,
      fsFactory: customFsFactory,
      audit: audit(),
    });
  }

  async function publishDomain(
    domain: DomainFixture,
    description: string,
    body = `# ${description}\n`,
    rawContent?: string,
  ): Promise<VersionId> {
    const operation = `${domain.name}-${sequence++}`;
    const head = await domain.store.readPublished();
    const workspace = await domain.store.begin({ operationId: `begin-${operation}`, base: head });
    const contentDir = path.join(workspace.path, 'content');
    fs.mkdirSync(contentDir, { recursive: true });
    fs.writeFileSync(
      path.join(contentDir, 'SKILL.md'),
      rawContent ?? skillMd(domain.name, description, body),
    );
    const candidate = await domain.store.save({
      workspaceId: workspace.id,
      operationId: `save-${operation}`,
      message: `domain fixture ${operation}`,
    });
    const result = await domain.store.publish({
      operationId: `publish-${operation}`,
      candidate,
      prefix: 'content',
      expectedPathRevision: domain.version,
      metadata: basis,
    });
    if (result.kind !== 'published') throw new Error(`domain fixture did not publish: ${result.kind}`);
    domain.version = result.version;
    return result.version;
  }

  async function makeDomain(name: string, description: string): Promise<DomainFixture> {
    const domainRepository = path.join(tempDir, `domain-${name}`);
    fs.mkdirSync(domainRepository, { recursive: true });
    const store = await createVersionStore({
      repositoryDir: domainRepository,
      workspaceParent: path.join(tempDir, `domain-${name}-workspaces`),
      fs: fsFactory(domainRepository),
      audit: audit(),
      openMode: 'create-if-absent',
    });
    const domain: DomainFixture = { name, repositoryDir: domainRepository, store, version: null };
    await publishDomain(domain, description);
    return domain;
  }

  async function bindDomain(
    poolId: Awaited<ReturnType<SkillDomainRegistry['initialize']>>['poolId'],
    member: DomainRegistryMember,
    domain: DomainFixture,
  ): Promise<void> {
    if (domain.version === null) throw new Error('domain fixture has no published version');
    await refs().bindDomainVersion({
      poolId,
      skillId: member.skillId,
      name: member.name,
      domainId: member.domainId,
      version: domain.version,
      repositoryDir: domain.repositoryDir,
    });
  }

  async function setupPool(names: readonly string[]): Promise<{
    registry: SkillDomainRegistry;
    poolId: Awaited<ReturnType<SkillDomainRegistry['initialize']>>['poolId'];
    view: PoolView;
    members: Array<{ member: DomainRegistryMember; domain: DomainFixture }>;
    service: SkillVersions;
  }> {
    await makeService();
    const registry = domains();
    const { poolId } = await registry.initialize();
    await refs().bindPoolRoute({ source: 'domain', poolId, repositoryDir });
    const members: Array<{ member: DomainRegistryMember; domain: DomainFixture }> = [];
    for (const name of names) {
      const member = await registry.prepareMember({
        name,
        requestId: `prepare-${name}`,
        expectedEpoch: (await registry.snapshot()).epoch,
      });
      const domain = await makeDomain(name, `${name}-old`);
      await bindDomain(poolId, member, domain);
      members.push({ member, domain });
    }
    const view = await registry.advanceView({
      requestId: 'initial-view',
      expectedEpoch: (await registry.snapshot()).epoch,
      activate: members.map(entry => entry.member.skillId),
      versions: members.map(entry => ({ skillId: entry.member.skillId, version: entry.domain.version! })),
    });
    return { registry, poolId, view, members, service: await makeService() };
  }

  domainIt('摘要停在第二成员前推进视图，已捕获摘要仍完整使用旧视图', async () => {
    const { registry, members } = await setupPool(['alpha', 'beta']);
    for (const entry of members) {
      await publishDomain(entry.domain, `${entry.member.name}-new`);
      await bindDomain((await registry.snapshot()).poolId, entry.member, entry.domain);
    }

    let releaseSecond!: () => void;
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    let markSecond!: () => void;
    const secondRead = new Promise<void>(resolve => { markSecond = resolve; });
    let reads = 0;
    const barrierFs = (baseDir: string): FileSystem => {
      const backend = fsFactory(baseDir);
      return new Proxy(backend, {
        get(target, key) {
          if (key === 'read') {
            return async (rel: string) => {
              if (rel === 'content/SKILL.md' && baseDir.includes(`${path.sep}tmp${path.sep}fixed-read-`)) {
                reads += 1;
                if (reads === 2) {
                  markSecond();
                  await secondGate;
                }
              }
              return target.read(rel);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
    const service = await makeService(barrierFs);
    const pending = service.formatPublishedForContext();
    await secondRead;
    const before = await registry.captureView();
    try {
      await registry.advanceView({
        requestId: 'advance-during-summary',
        expectedEpoch: (await registry.snapshot()).epoch,
        versions: members.map(entry => ({ skillId: entry.member.skillId, version: entry.domain.version! })),
      });
    } finally {
      releaseSecond();
    }
    expect(await pending).toBe(
      '## Available Skills\n- alpha: alpha-old\n- beta: beta-old\n',
    );
    expect(before?.viewId).not.toBe((await registry.captureView())?.viewId);

    const started = performance.now();
    const next = await service.formatPublishedForContext();
    const elapsedMs = performance.now() - started;
    console.log(`STEP_E_PERF domain-summary members=2 fixedExports=2 elapsedMs=${elapsedMs.toFixed(3)}`);
    expect(next).toBe('## Available Skills\n- alpha: alpha-new\n- beta: beta-new\n');
  });

  domainIt('域新 head 已发布并绑定但视图未推进时，read/load/摘要均保持旧版本', async () => {
    const { registry, poolId, members, service } = await setupPool(['alpha']);
    const [{ member, domain }] = members;
    const oldToken = (await service.readPublished('alpha')).sourceVersion;

    await publishDomain(domain, 'alpha-new');
    await bindDomain(poolId, member, domain);
    expect((await service.readPublished('alpha')).sourceVersion).toBe(oldToken);
    expect(await service.loadPublished('alpha')).toBe(skillMd('alpha', 'alpha-old', '# alpha-old\n'));
    expect(await service.formatPublishedForContext()).toBe('## Available Skills\n- alpha: alpha-old\n');

    await registry.advanceView({
      requestId: 'publish-alpha-new-view',
      expectedEpoch: (await registry.snapshot()).epoch,
      versions: [{ skillId: member.skillId, version: domain.version! }],
    });
    expect((await service.readPublished('alpha')).sourceVersion).not.toBe(oldToken);
    expect(await service.loadPublished('alpha')).toBe(skillMd('alpha', 'alpha-new', '# alpha-new\n'));
    expect(await service.formatPublishedForContext()).toBe('## Available Skills\n- alpha: alpha-new\n');
  });

  domainIt('preparing 成员不可见，只有原子 advance 激活并纳入视图后才公开', async () => {
    const { registry, poolId, view, service } = await setupPool(['alpha']);
    const member = await registry.prepareMember({
      name: 'beta',
      requestId: 'prepare-beta-later',
      expectedEpoch: (await registry.snapshot()).epoch,
    });
    const domain = await makeDomain('beta', 'beta-ready-but-preparing');
    await bindDomain(poolId, member, domain);

    expect((await registry.captureView())?.members.map(entry => entry.name)).toEqual(['alpha']);
    expect((await registry.captureView())?.viewId).toBe(view.viewId);
    expect(await service.formatPublishedForContext()).toBe('## Available Skills\n- alpha: alpha-old\n');
    await expect(service.readPublished('beta')).rejects.toMatchObject({ kind: 'not_found' });

    await registry.advanceView({
      requestId: 'activate-beta-view',
      expectedEpoch: (await registry.snapshot()).epoch,
      activate: [member.skillId],
      versions: [
        { skillId: view.members[0].skillId, version: view.members[0].version },
        { skillId: member.skillId, version: domain.version! },
      ],
    });
    expect(await service.formatPublishedForContext()).toContain('- beta: beta-ready-but-preparing\n');
  });

  domainIt('epoch 失配拒绝推进，advance 重放/漂移及成员状态+view 原子记录正确', async () => {
    const registry = domains();
    const initialized = await registry.initialize();
    expect(initialized).toEqual({ schema: 1, poolId: initialized.poolId, epoch: 0, members: [] });
    const alpha = await registry.prepareMember({ name: 'alpha', requestId: 'p-alpha', expectedEpoch: 0 });
    const beta = await registry.prepareMember({ name: 'beta', requestId: 'p-beta', expectedEpoch: 1 });
    expect((await registry.snapshot())).not.toHaveProperty('currentView');

    const input = {
      requestId: 'view-alpha',
      expectedEpoch: 2,
      activate: [alpha.skillId],
      versions: [{ skillId: alpha.skillId, version: 'alpha-v1' as VersionId }],
    };
    const first = await registry.advanceView(input);
    const rawAfterFirst = fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8');
    expect(await registry.advanceView(input)).toEqual(first);
    expect(fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8')).toBe(rawAfterFirst);
    await expect(registry.advanceView({
      ...input,
      versions: [{ skillId: alpha.skillId, version: 'alpha-drift' as VersionId }],
    })).rejects.toMatchObject({ kind: 'request_conflict' });
    await expect(registry.advanceView({
      requestId: 'stale-view',
      expectedEpoch: 2,
      versions: [{ skillId: alpha.skillId, version: 'alpha-v1' as VersionId }],
    })).rejects.toMatchObject({ kind: 'epoch_conflict' });
    expect(fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8')).toBe(rawAfterFirst);

    const next = await registry.advanceView({
      requestId: 'atomic-retire-activate',
      expectedEpoch: 3,
      activate: [beta.skillId],
      retire: [alpha.skillId],
      versions: [{ skillId: beta.skillId, version: 'beta-v1' as VersionId }],
    });
    const record = await registry.snapshot();
    expect(record.epoch).toBe(4);
    expect(record.members.find(member => member.skillId === alpha.skillId)).toMatchObject({ state: 'retired', retiredAtEpoch: 4 });
    expect(record.members.find(member => member.skillId === beta.skillId)).toMatchObject({ state: 'active' });
    expect(record.currentView).toEqual(next);
    expect(next.members).toEqual([{
      skillId: beta.skillId,
      name: 'beta',
      domainId: beta.domainId,
      version: 'beta-v1',
    }]);
    const operations = (JSON.parse(fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8')) as {
      operations: Array<{ action: string; fromEpoch: number; toEpoch: number }>;
    }).operations;
    expect(operations.at(-1)).toMatchObject({ action: 'advance_view', fromEpoch: 3, toEpoch: 4 });

    const rawBeforeLegacyRetire = fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8');
    await expect(registry.retireMember({
      skillId: beta.skillId, requestId: 'legacy-retire', expectedEpoch: 4,
    })).rejects.toMatchObject({ kind: 'invalid_transition' });
    expect(fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8')).toBe(rawBeforeLegacyRetire);

    const gamma = await registry.prepareMember({ name: 'gamma', requestId: 'prepare-gamma', expectedEpoch: 4 });
    const rawBeforeLegacyActivate = fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8');
    await expect(registry.activateMember({
      skillId: gamma.skillId, requestId: 'legacy-activate', expectedEpoch: 5,
    })).rejects.toMatchObject({ kind: 'invalid_transition' });
    expect(fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8')).toBe(rawBeforeLegacyActivate);
    expect(await registry.captureView()).toEqual(next);
    expect((await registry.snapshot()).members.find(member => member.skillId === gamma.skillId))
      .toMatchObject({ state: 'preparing' });
  });

  domainIt('任一成员固定版本不可读时整次摘要失败并带 pool/view/member 证据', async () => {
    const { registry, poolId, members, service } = await setupPool(['alpha', 'beta']);
    const view = await registry.advanceView({
      requestId: 'broken-member-view',
      expectedEpoch: (await registry.snapshot()).epoch,
      versions: [
        { skillId: members[0].member.skillId, version: members[0].domain.version! },
        { skillId: members[1].member.skillId, version: 'version-not-present' as VersionId },
      ],
    });
    const projection = path.join(stateDir, 'projection', 'beta', 'SKILL.md');
    fs.mkdirSync(path.dirname(projection), { recursive: true });
    fs.writeFileSync(projection, skillMd('beta', 'projection-fallback'));

    const error = await service.formatPublishedForContext().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    const typed = error as SkillVersionError;
    expect(typed.kind).toBe('store_error');
    expect(typed.cause).toBeInstanceOf(SkillVersionError);
    expect(typed.message).toContain(`pool=${poolId}`);
    expect(typed.message).toContain(`view=${view.viewId}`);
    expect(typed.message).toContain(`member=${members[1].member.skillId}`);
    expect(typed.evidence).toEqual(expect.arrayContaining([
      `pool=${poolId}`,
      `view=${view.viewId}`,
      `member=${members[1].member.skillId}`,
      `domain=${members[1].member.domainId}`,
      'version=version-not-present',
    ]));
    expect(typed.message).not.toContain('projection-fallback');
  });

  domainIt('成员 frontmatter 解析失败同样整次失败，保留 view/member 与原解析 cause', async () => {
    const { registry, poolId, members, service } = await setupPool(['alpha', 'beta']);
    const broken = members[1];
    await publishDomain(
      broken.domain,
      'broken',
      '',
      '---\nname: beta\ndescription: beta-broken\nno closing fence',
    );
    await bindDomain(poolId, broken.member, broken.domain);
    const view = await registry.advanceView({
      requestId: 'parse-failure-view',
      expectedEpoch: (await registry.snapshot()).epoch,
      versions: [
        { skillId: members[0].member.skillId, version: members[0].domain.version! },
        { skillId: broken.member.skillId, version: broken.domain.version! },
      ],
    });

    const error = await service.formatPublishedForContext().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SkillVersionError);
    const typed = error as SkillVersionError;
    expect(typed.message).toContain(`pool=${poolId}`);
    expect(typed.message).toContain(`view=${view.viewId}`);
    expect(typed.message).toContain(`member=${broken.member.skillId}`);
    expect(typed.cause).toBeInstanceOf(Error);
    expect((typed.cause as Error).message).toContain('Malformed frontmatter');
  });

  domainIt('并发 advance 不丢更新，审计携带 viewId 与新旧 epoch', async () => {
    const auditSink = makeAudit();
    const makeRegistry = () => createSkillDomainRegistry({ routingDir, fsFactory, audit: auditSink.audit });
    const registry = makeRegistry();
    await registry.initialize();
    const alpha = await registry.prepareMember({ name: 'alpha', requestId: 'prepare', expectedEpoch: 0 });
    await registry.advanceView({
      requestId: 'initial',
      expectedEpoch: 1,
      activate: [alpha.skillId],
      versions: [{ skillId: alpha.skillId, version: 'v1' as VersionId }],
    });
    const input = (requestId: string, version: string) => ({
      requestId,
      expectedEpoch: 2,
      versions: [{ skillId: alpha.skillId, version: version as VersionId }],
    });
    const results = await Promise.allSettled([
      makeRegistry().advanceView(input('concurrent-a', 'v2')),
      makeRegistry().advanceView(input('concurrent-b', 'v3')),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ kind: 'epoch_conflict' });

    const record = await registry.snapshot();
    expect(record.epoch).toBe(3);
    expect(record.currentView?.epoch).toBe(3);
    expect(['v2', 'v3']).toContain(record.currentView?.members[0].version);
    const stored = JSON.parse(fs.readFileSync(path.join(routingDir, 'domains.json'), 'utf8')) as {
      operations: unknown[];
    };
    expect(stored.operations).toHaveLength(3);
    const auditLine = auditSink.events.find(event => event[0] === 'skill_domain_transition'
      && event.some(column => typeof column === 'string' && column.includes('"action":"advance_view"')
        && column.includes('"oldEpoch":2') && column.includes('"newEpoch":3')));
    expect(auditLine?.join('\n')).toContain(`"viewId":"${record.currentView!.viewId}"`);
  });

  it.each(['dangling', 'duplicate', 'wrong-binding', 'missing-active'])(
    'currentView %s 持久损坏被拒绝',
    async mode => {
      const registry = domains();
      await registry.initialize();
      const alpha = await registry.prepareMember({ name: 'alpha', requestId: 'prepare', expectedEpoch: 0 });
      await registry.advanceView({
        requestId: 'initial',
        expectedEpoch: 1,
        activate: [alpha.skillId],
        versions: [{ skillId: alpha.skillId, version: 'v1' as VersionId }],
      });
      const registryFile = path.join(routingDir, 'domains.json');
      const stored = JSON.parse(fs.readFileSync(registryFile, 'utf8')) as {
        currentView: PoolView;
      };
      if (mode === 'dangling') {
        stored.currentView.members.push({
          skillId: 'skill-dangling' as DomainRegistryMember['skillId'],
          name: 'dangling',
          domainId: 'domain-dangling' as DomainRegistryMember['domainId'],
          version: 'v1' as VersionId,
        });
      } else if (mode === 'duplicate') {
        stored.currentView.members.push({ ...stored.currentView.members[0] });
      } else if (mode === 'wrong-binding') {
        stored.currentView.members[0].domainId = 'domain-wrong' as DomainRegistryMember['domainId'];
      } else {
        stored.currentView.members = [];
      }
      fs.writeFileSync(registryFile, JSON.stringify(stored));
      await expect(registry.captureView()).rejects.toMatchObject({ kind: 'store_error' });
    },
  );

  domainIt('legacy/archive 摘要保持 D 的逐字输出', async () => {
    fs.mkdirSync(path.join(repositoryDir, 'alpha'), { recursive: true });
    fs.writeFileSync(
      path.join(repositoryDir, 'alpha', 'SKILL.md'),
      skillMd('alpha', 'legacy-description', '# legacy\n'),
    );
    const legacy = await makeService();
    const expected = '## Available Skills\n- alpha: legacy-description\n';
    expect(await legacy.formatPublishedForContext()).toBe(expected);

    const originalRepositoryDir = fs.realpathSync(repositoryDir);
    const archiveDir = path.join(tempDir, 'archive');
    fs.renameSync(repositoryDir, archiveDir);
    const registry = domains();
    const { poolId } = await registry.initialize();
    await refs().bindPoolRoute({
      source: 'archive',
      poolId,
      repositoryDir: archiveDir,
      originalRepositoryDir,
    });
    const archived = await makeService();
    expect(await archived.formatPublishedForContext()).toBe(expected);
  });

  domainIt('登记损坏仍以 DomainRegistryError fail-closed，不伪造 PoolView', async () => {
    const registry = domains();
    await registry.initialize();
    fs.writeFileSync(path.join(routingDir, 'domains.json'), '{broken');
    await expect(registry.captureView()).rejects.toBeInstanceOf(DomainRegistryError);
  });
});
