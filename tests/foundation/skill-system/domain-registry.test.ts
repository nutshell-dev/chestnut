/**
 * Phase 2336 Step C：domains.json 稳定世代、条件更新与 fail-closed 合同。
 * 仅使用临时状态根；不创建物理域、不接触真实池或旧读写路由。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  createSkillDomainRegistry,
  DomainRegistryError,
  type DomainRegistryErrorKind,
  type SkillDomainRegistry,
} from '../../../src/foundation/skill-system/index.js';
import { SKILL_DOMAIN_REGISTRY_FILE } from '../../../src/foundation/skill-system/skill-paths.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

let tempDir: string;
let routingDir: string;
let auditSink: ReturnType<typeof makeAudit>;

beforeEach(async () => {
  tempDir = await createTrackedTempDir('skill-domain-registry-');
  routingDir = path.join(tempDir, 'state');
  auditSink = makeAudit();
});

afterEach(async () => {
  await cleanupTempDir(tempDir);
});

function makeRegistry(): SkillDomainRegistry {
  return createSkillDomainRegistry({
    routingDir,
    fsFactory: baseDir => new NodeFileSystem({ baseDir }),
    audit: auditSink.audit,
  });
}

async function initialized(): Promise<SkillDomainRegistry> {
  const registry = makeRegistry();
  await registry.initialize();
  return registry;
}

function registryPath(): string {
  return path.join(routingDir, SKILL_DOMAIN_REGISTRY_FILE);
}

function readRaw(): string {
  return fs.readFileSync(registryPath(), 'utf8');
}

async function expectDomainError(
  promise: Promise<unknown>,
  kind: DomainRegistryErrorKind,
): Promise<DomainRegistryError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainRegistryError);
    expect((error as DomainRegistryError).kind).toBe(kind);
    return error as DomainRegistryError;
  }
  throw new Error(`expected DomainRegistryError(${kind})`);
}

describe('SkillSystem domain registry（Phase 2336 Step C）', () => {
  it('并发/重复初始化幂等，稳定 poolId 且不创建任何物理域', async () => {
    const [first, second] = await Promise.all([
      makeRegistry().initialize(),
      makeRegistry().initialize(),
    ]);
    expect(second.poolId).toBe(first.poolId);
    expect(first).toEqual({ schema: 1, poolId: first.poolId, epoch: 0, members: [] });
    expect(JSON.parse(readRaw())).toMatchObject({ operations: [] });

    const raw = readRaw();
    const replay = await makeRegistry().initialize();
    expect(replay.poolId).toBe(first.poolId);
    expect(readRaw()).toBe(raw);
    expect(fs.readdirSync(routingDir).sort()).toEqual([
      SKILL_DOMAIN_REGISTRY_FILE,
      'state-lock-observations',
    ]);
  });

  it('同名并发申请线性化：只一个成功，preparing 仍占用名称', async () => {
    const registry = await initialized();
    const results = await Promise.allSettled([
      makeRegistry().prepareMember({ name: 'alpha', requestId: 'prepare-a', expectedEpoch: 0 }),
      makeRegistry().prepareMember({ name: 'alpha', requestId: 'prepare-b', expectedEpoch: 0 }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(DomainRegistryError);
    expect(['epoch_conflict', 'duplicate_name']).toContain((rejected.reason as DomainRegistryError).kind);

    expect((await registry.snapshot()).members).toHaveLength(1);
    await expectDomainError(
      registry.prepareMember({ name: 'alpha', requestId: 'prepare-c', expectedEpoch: 1 }),
      'duplicate_name',
    );
    expect((await registry.snapshot()).members).toHaveLength(1);
  });

  it('retired 保留旧世代；同名重建获得不复用的 skillId/domainId', async () => {
    const registry = await initialized();
    const original = await registry.prepareMember({ name: 'alpha', requestId: 'p1', expectedEpoch: 0 });
    await registry.activateMember({ skillId: original.skillId, requestId: 'a1', expectedEpoch: 1 });
    const retired = await registry.retireMember({
      skillId: original.skillId,
      requestId: 'r1',
      expectedEpoch: 2,
    });
    expect(retired).toMatchObject({ state: 'retired', retiredAtEpoch: 3 });

    const replacement = await registry.prepareMember({ name: 'alpha', requestId: 'p2', expectedEpoch: 3 });
    expect(replacement.skillId).not.toBe(original.skillId);
    expect(replacement.domainId).not.toBe(original.domainId);
    expect(replacement).toMatchObject({ state: 'preparing', createdAtEpoch: 4 });
    const record = await registry.snapshot();
    expect(record.members).toHaveLength(2);
    expect(record.members.find(member => member.skillId === original.skillId)).toMatchObject({
      name: 'alpha',
      state: 'retired',
      domainId: original.domainId,
    });
  });

  it('active 查询只含 active；preparing 与 retired 均不可见', async () => {
    const registry = await initialized();
    const member = await registry.prepareMember({ name: 'alpha', requestId: 'p1', expectedEpoch: 0 });
    expect(await registry.activeMembers()).toEqual([]);

    await registry.activateMember({ skillId: member.skillId, requestId: 'a1', expectedEpoch: 1 });
    expect(await registry.activeMembers()).toEqual([
      expect.objectContaining({ skillId: member.skillId, state: 'active' }),
    ]);
    await registry.retireMember({ skillId: member.skillId, requestId: 'r1', expectedEpoch: 2 });
    expect(await registry.activeMembers()).toEqual([]);
  });

  it('两个并发更新不丢更新：过期者显式失败后按新 epoch 续作', async () => {
    const registry = await initialized();
    const inputs = [
      { name: 'alpha', requestId: 'prepare-alpha', expectedEpoch: 0 },
      { name: 'beta', requestId: 'prepare-beta', expectedEpoch: 0 },
    ];
    const results = await Promise.allSettled([
      makeRegistry().prepareMember(inputs[0]),
      makeRegistry().prepareMember(inputs[1]),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);

    for (const [index, result] of results.entries()) {
      if (result.status !== 'rejected') continue;
      expect(result.reason).toBeInstanceOf(DomainRegistryError);
      expect((result.reason as DomainRegistryError).kind).toBe('epoch_conflict');
      const current = await registry.snapshot();
      await registry.prepareMember({ ...inputs[index], expectedEpoch: current.epoch });
    }
    const record = await registry.snapshot();
    expect(record.members.map(member => member.name).sort()).toEqual(['alpha', 'beta']);
    expect(record.epoch).toBe(2);
    expect(JSON.parse(readRaw()).operations).toHaveLength(2);
  });

  it('同请求重放返回首次事实且不推进 epoch；输入漂移显式失败', async () => {
    const registry = await initialized();
    const input = { name: 'alpha', requestId: 'same-request', expectedEpoch: 0 };
    const first = await registry.prepareMember(input);
    await registry.activateMember({ skillId: first.skillId, requestId: 'activate', expectedEpoch: 1 });
    const before = await registry.snapshot();

    const replayed = await makeRegistry().prepareMember(input);
    expect(replayed).toEqual(first);
    expect(replayed.state).toBe('preparing');
    expect((await registry.snapshot()).epoch).toBe(before.epoch);
    expect((await registry.snapshot()).members[0].state).toBe('active');

    await expectDomainError(
      registry.prepareMember({ ...input, name: 'different' }),
      'request_conflict',
    );
    expect((await registry.snapshot()).epoch).toBe(before.epoch);
  });

  it('epoch 陈旧更新被拒且不改写登记，并记录迁移/失败审计', async () => {
    const registry = await initialized();
    const member = await registry.prepareMember({ name: 'alpha', requestId: 'p1', expectedEpoch: 0 });
    const before = readRaw();
    await expectDomainError(
      registry.activateMember({ skillId: member.skillId, requestId: 'stale', expectedEpoch: 0 }),
      'epoch_conflict',
    );
    expect(readRaw()).toBe(before);

    const types = auditSink.events.map(event => event[0]);
    expect(types).toContain('skill_domain_transition');
    expect(types).toContain('skill_domain_operation_failed');
    const transition = auditSink.events.find(event => event[0] === 'skill_domain_transition'
      && event.some(col => typeof col === 'string' && col.includes('"action":"prepare"')));
    expect(transition).toBeDefined();
    expect(transition?.join('\n')).not.toContain('publish');
  });

  it.each([
    ['损坏 JSON', '{not-json'],
    ['未知 schema', JSON.stringify({ schema: 99, poolId: 'pool-old', epoch: 7, members: [] })],
  ])('%s显式失败且 initialize/更新均不改写原件', async (_label, raw) => {
    fs.mkdirSync(routingDir, { recursive: true });
    fs.writeFileSync(registryPath(), raw);
    const registry = makeRegistry();

    await expectDomainError(registry.snapshot(), 'store_error');
    await expectDomainError(registry.initialize(), 'store_error');
    await expectDomainError(
      registry.prepareMember({ name: 'alpha', requestId: 'p1', expectedEpoch: 0 }),
      'store_error',
    );
    expect(readRaw()).toBe(raw);
  });

  it('缺席登记不伪造空成员集合；只能经 initialize 建立', async () => {
    const registry = makeRegistry();
    await expectDomainError(registry.snapshot(), 'not_initialized');
    await expectDomainError(registry.activeMembers(), 'not_initialized');
    expect(fs.existsSync(registryPath())).toBe(false);
  });
});
