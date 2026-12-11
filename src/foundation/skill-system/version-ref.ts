/**
 * Phase 2336 Step D：持久读路由与版本引用。
 *
 * 旧 raw VersionId 仍由原整池/档案 owner 判读。域 token 只是定位载荷，
 * 不是有效性证明；每次回查都精确核对本文件与 domains.json 的稳定世代。
 * 普通读取绝不补写绑定，绑定由后续迁移/写流程或隔离测试夹具显式建立。
 */

import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import { isFileNotFound, type FileSystem } from '../fs/index.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import type { VersionId } from '../version-store/index.js';
import { createSkillDomainRegistry } from './domain-registry.js';
import type {
  DomainId,
  DomainRegistryMember,
  PoolId,
  PoolView,
  PoolViewMember,
  SkillId,
} from './domain-types.js';
import { withSkillStateLock } from './state-lock.js';
import { SkillVersionError } from './version-types.js';

const VERSION_REFS_FILE = 'version-refs.json';
const TOKEN_PREFIX = 'skill-version-v1.';

export type FixedReadSource = 'legacy' | 'archive' | 'domain';

export interface PoolReadRoute {
  source: FixedReadSource;
  poolId: PoolId | null;
  repositoryDir: string;
  originalRepositoryDir?: string;
  /** domain 路由下旧整池若已保留式改名，raw 引用回查该档案。 */
  archiveRepositoryDir?: string;
  /** F-4 迁移路由的旧状态/工作区档案；普通 bindPoolRoute 签名与行为不变。 */
  archiveStateDir?: string;
  archiveWorkspaceParent?: string;
}

export interface FixedReadSelection {
  source: FixedReadSource;
  version: VersionId;
  prefix: string;
  repositoryDir: string;
  originalRepositoryDir?: string;
  poolId?: PoolId;
  skillId?: SkillId;
  domainId?: DomainId;
}

interface DomainVersionBinding {
  bindingId: string;
  poolId: PoolId;
  skillId: SkillId;
  name: string;
  domainId: DomainId;
  version: string;
  repositoryDir: string;
  archiveRepositoryDir?: string;
}

interface VersionRefRecord {
  schema: 1;
  route: PoolReadRoute | null;
  bindings: DomainVersionBinding[];
}

interface OpaqueTokenPayload {
  schema: 1;
  bindingId: string;
  poolId: PoolId;
  skillId: SkillId;
  name: string;
  domainId: DomainId;
  version: string;
}

export interface SkillVersionRefStoreOptions {
  routingDir: string;
  legacyRepositoryDir: string;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
}

export interface BindPoolRouteInput {
  source: 'archive' | 'domain';
  poolId: PoolId;
  /** archive = 保留式改名后的库；domain = 原整池路径（仅作池身份核对）。 */
  repositoryDir: string;
  /** archive 必填：改名前绝对规范路径，供 VersionStore 旧记录精确映射。 */
  originalRepositoryDir?: string;
  /** source=domain 可选：旧整池的档案位置；需同时给 originalRepositoryDir。 */
  archiveRepositoryDir?: string;
}

export interface BindDomainVersionInput {
  poolId: PoolId;
  skillId: SkillId;
  name: string;
  domainId: DomainId;
  version: VersionId;
  /** 已由调用方按 poolId/domainId 规则建立的独立域库；本步不创建它。 */
  repositoryDir: string;
}

export interface BindMigrationDomainVersionInput extends BindDomainVersionInput {
  migrationId: string;
}

function invalid(message: string, cause?: unknown): SkillVersionError {
  return new SkillVersionError('invalid_argument', message, {
    cause,
    evidence: [VERSION_REFS_FILE],
  });
}

function corrupt(message: string, cause?: unknown): SkillVersionError {
  return new SkillVersionError('store_error', message, {
    cause,
    evidence: [VERSION_REFS_FILE],
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function absolute(value: unknown): value is string {
  return nonEmpty(value) && path.isAbsolute(value) && path.normalize(value) === value;
}

function assertRoute(value: unknown): asserts value is PoolReadRoute | null {
  if (value === null) return;
  if (!isRecord(value) || (value.source !== 'archive' && value.source !== 'domain')
      || !nonEmpty(value.poolId) || !absolute(value.repositoryDir)) {
    throw corrupt(`corrupt pool read route: ${VERSION_REFS_FILE}`);
  }
  if (value.source === 'archive' && !absolute(value.originalRepositoryDir)) {
    throw corrupt(`archive route lacks exact originalRepositoryDir: ${VERSION_REFS_FILE}`);
  }
  if (value.originalRepositoryDir !== undefined && !absolute(value.originalRepositoryDir)) {
    throw corrupt(`invalid originalRepositoryDir: ${VERSION_REFS_FILE}`);
  }
  if (value.archiveRepositoryDir !== undefined
      && (!absolute(value.archiveRepositoryDir) || value.source !== 'domain'
        || !absolute(value.originalRepositoryDir))) {
    throw corrupt(`invalid domain legacy archive route: ${VERSION_REFS_FILE}`);
  }
  if ((value.archiveStateDir === undefined) !== (value.archiveWorkspaceParent === undefined)
      || (value.archiveStateDir !== undefined
        && (value.source !== 'domain' || !absolute(value.archiveStateDir)
          || !absolute(value.archiveWorkspaceParent)))) {
    throw corrupt(`invalid domain legacy state/workspace archive route: ${VERSION_REFS_FILE}`);
  }
}

function assertBinding(value: unknown, index: number): asserts value is DomainVersionBinding {
  if (!isRecord(value) || !nonEmpty(value.bindingId) || !nonEmpty(value.poolId)
      || !nonEmpty(value.skillId) || !nonEmpty(value.name) || !nonEmpty(value.domainId)
      || !nonEmpty(value.version) || !absolute(value.repositoryDir)) {
    throw corrupt(`corrupt domain version binding ${index}: ${VERSION_REFS_FILE}`);
  }
}

function assertRecord(value: unknown): asserts value is VersionRefRecord {
  if (!isRecord(value) || value.schema !== 1 || !Array.isArray(value.bindings)) {
    throw corrupt(`corrupt or unsupported version references: ${VERSION_REFS_FILE}`);
  }
  assertRoute(value.route);
  const ids = new Set<string>();
  for (const [index, binding] of value.bindings.entries()) {
    assertBinding(binding, index);
    if (ids.has(binding.bindingId)) throw corrupt(`duplicate version bindingId: ${binding.bindingId}`);
    ids.add(binding.bindingId);
  }
}

function legacyRoute(repositoryDir: string): PoolReadRoute {
  return { source: 'legacy', poolId: null, repositoryDir };
}

function selectionFromBinding(binding: DomainVersionBinding): FixedReadSelection {
  return {
    source: 'domain',
    version: binding.version as VersionId,
    prefix: 'content',
    repositoryDir: binding.repositoryDir,
    poolId: binding.poolId,
    skillId: binding.skillId,
    domainId: binding.domainId,
  };
}

function encodeToken(payload: OpaqueTokenPayload): string {
  return TOKEN_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeToken(reference: string): OpaqueTokenPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(reference.slice(TOKEN_PREFIX.length), 'base64url').toString('utf8')) as unknown;
  } catch (error) {
    throw invalid('malformed opaque skill version token', error);
  }
  if (!isRecord(parsed) || parsed.schema !== 1 || !nonEmpty(parsed.bindingId)
      || !nonEmpty(parsed.poolId) || !nonEmpty(parsed.skillId) || !nonEmpty(parsed.name)
      || !nonEmpty(parsed.domainId) || !nonEmpty(parsed.version)) {
    throw invalid('malformed opaque skill version token payload');
  }
  return parsed as unknown as OpaqueTokenPayload;
}

export function isOpaqueSkillVersionToken(reference: string): boolean {
  return reference.startsWith(TOKEN_PREFIX);
}

/**
 * 内部持久绑定 API。公开 SkillVersions 面不暴露它；F/G 与测试夹具可直接
 * 从本模块装配。相同输入重放幂等，任何漂移/错绑均拒绝而不覆盖旧事实。
 */
export function createSkillVersionRefStore(opts: SkillVersionRefStoreOptions) {
  const stateFs = opts.fsFactory(opts.routingDir);
  const domains = createSkillDomainRegistry({
    routingDir: opts.routingDir,
    fsFactory: opts.fsFactory,
    audit: opts.audit,
  });

  async function read(): Promise<VersionRefRecord> {
    let raw: string;
    try {
      raw = await stateFs.read(VERSION_REFS_FILE);
    } catch (error) {
      if (isFileNotFound(error)) return { schema: 1, route: null, bindings: [] };
      throw corrupt(`version reference read failed: ${formatErr(error)}`, error);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      throw corrupt(`version references are not valid JSON: ${VERSION_REFS_FILE}`, error);
    }
    assertRecord(parsed);
    return parsed;
  }

  async function write(record: VersionRefRecord): Promise<void> {
    assertRecord(record);
    const receipt = await stateFs.writeAtomic(VERSION_REFS_FILE, JSON.stringify(record, null, 2));
    if (receipt.kind !== 'durable') {
      throw corrupt(`version reference update is not durable (${receipt.kind})`, receipt.error);
    }
  }

  async function poolRoute(): Promise<PoolReadRoute> {
    const stored = (await read()).route;
    const migration = await domains.migrationRoute();
    const fromRegistry: PoolReadRoute | null = migration === null ? null : {
      source: 'domain',
      poolId: migration.poolId,
      repositoryDir: migration.legacyRepositoryDir,
      originalRepositoryDir: migration.legacyRepositoryDir,
      archiveRepositoryDir: migration.legacyRepositoryArchive,
      archiveStateDir: migration.legacyStateArchive,
      archiveWorkspaceParent: migration.legacyWorkspaceArchive,
    };
    if (fromRegistry !== null) assertRoute(fromRegistry);
    if (stored !== null && fromRegistry !== null
        && JSON.stringify(stored) !== JSON.stringify(fromRegistry)) {
      throw corrupt('legacy route binding and registry-owned migration route disagree');
    }
    return fromRegistry ?? stored ?? legacyRoute(opts.legacyRepositoryDir);
  }

  async function bindPoolRoute(input: BindPoolRouteInput): Promise<void> {
    if (!nonEmpty(input.poolId) || !absolute(input.repositoryDir)) {
      throw invalid('poolId and normalized absolute repositoryDir are required');
    }
    if (input.source === 'archive' && !absolute(input.originalRepositoryDir)) {
      throw invalid('archive binding requires normalized absolute originalRepositoryDir');
    }
    if (input.archiveRepositoryDir !== undefined
        && (input.source !== 'domain' || !absolute(input.archiveRepositoryDir)
          || !absolute(input.originalRepositoryDir))) {
      throw invalid('domain legacy archive binding requires exact archive and original absolute paths');
    }
    await stateFs.ensureDir('.');
    await withSkillStateLock(stateFs, async () => {
      const record = await read();
      const next: PoolReadRoute = {
        source: input.source,
        poolId: input.poolId,
        repositoryDir: input.repositoryDir,
        ...(input.originalRepositoryDir !== undefined
          ? { originalRepositoryDir: input.originalRepositoryDir } : {}),
        ...(input.archiveRepositoryDir !== undefined
          ? { archiveRepositoryDir: input.archiveRepositoryDir } : {}),
      };
      if (record.route !== null) {
        if (JSON.stringify(record.route) !== JSON.stringify(next)) {
          throw invalid('pool read route is already bound to different persistent facts');
        }
        return;
      }
      record.route = next;
      await write(record);
    });
  }

  async function bindDomainVersionInternal(
    input: BindDomainVersionInput,
    migrationId: string | null,
  ): Promise<string> {
    if (!nonEmpty(input.poolId) || !nonEmpty(input.skillId) || !nonEmpty(input.name)
        || !nonEmpty(input.domainId) || !nonEmpty(input.version) || !absolute(input.repositoryDir)
        || (migrationId !== null && !nonEmpty(migrationId))) {
      throw invalid('domain version binding requires exact IDs, version and normalized absolute repositoryDir');
    }
    const registry = await domains.snapshot();
    const member = registry.members.find(candidate => candidate.skillId === input.skillId);
    if (registry.poolId !== input.poolId || member === undefined
        || member.domainId !== input.domainId || member.name !== input.name) {
      throw invalid('domain version binding does not match the persistent domain generation');
    }
    await stateFs.ensureDir('.');
    return withSkillStateLock(stateFs, async () => {
      const record = await read();
      if (migrationId === null) {
        const route = await poolRoute();
        if (route.source !== 'domain' || route.poolId !== input.poolId) {
          throw invalid('domain version binding requires the matching persistent domain pool route');
        }
      }
      if (migrationId !== null) {
        const migrationRoute = await domains.migrationRoute();
        if (migrationRoute !== null && migrationRoute.migrationId !== migrationId) {
          throw invalid('migration version binding belongs to a different migration route');
        }
      }
      const exact = record.bindings.filter(binding => binding.poolId === input.poolId
        && binding.skillId === input.skillId && binding.domainId === input.domainId);
      const conflicting = exact.find(binding => binding.name !== input.name
        || binding.repositoryDir !== input.repositoryDir);
      if (conflicting !== undefined) {
        throw invalid('domain generation is already bound to different name or repository facts');
      }
      const prior = exact.find(binding => binding.version === input.version);
      if (prior !== undefined) return prior.bindingId;
      const binding: DomainVersionBinding = {
        bindingId: `binding-${newUuid()}`,
        poolId: input.poolId,
        skillId: input.skillId,
        name: input.name,
        domainId: input.domainId,
        version: input.version as string,
        repositoryDir: input.repositoryDir,
      };
      record.bindings.push(binding);
      await write(record);
      return binding.bindingId;
    });
  }

  async function bindDomainVersion(input: BindDomainVersionInput): Promise<string> {
    return bindDomainVersionInternal(input, null);
  }

  /** F-4 only: persist all fixed baseline bindings before registry exposes the route. */
  async function bindMigrationDomainVersion(
    input: BindMigrationDomainVersionInput,
  ): Promise<string> {
    return bindDomainVersionInternal(input, input.migrationId);
  }

  async function requireBinding(token: OpaqueTokenPayload): Promise<DomainVersionBinding> {
    const record = await read();
    const binding = record.bindings.find(candidate => candidate.bindingId === token.bindingId);
    if (binding === undefined || binding.poolId !== token.poolId
        || binding.skillId !== token.skillId || binding.name !== token.name
        || binding.domainId !== token.domainId || binding.version !== token.version) {
      throw invalid('opaque skill version token has no exact persistent binding');
    }
    const route = await poolRoute();
    if (route.source !== 'domain' || route.poolId !== binding.poolId) {
      throw invalid('opaque skill version token pool route does not match its binding');
    }
    const registry = await domains.snapshot();
    const member = registry.members.find(candidate => candidate.skillId === binding.skillId);
    if (registry.poolId !== binding.poolId || member === undefined
        || member.domainId !== binding.domainId || member.name !== binding.name) {
      throw invalid('opaque skill version token does not match its persistent domain generation');
    }
    return binding;
  }

  async function issueDomainToken(selection: FixedReadSelection & {
    poolId: PoolId; skillId: SkillId; domainId: DomainId;
  }, name: string): Promise<string> {
    const record = await read();
    const binding = record.bindings.find(candidate => candidate.poolId === selection.poolId
      && candidate.skillId === selection.skillId && candidate.domainId === selection.domainId
      && candidate.name === name && candidate.version === selection.version
      && candidate.repositoryDir === selection.repositoryDir);
    if (binding === undefined) {
      throw invalid(`domain version is not persistently bound; refusing to issue a token: ${name}`);
    }
    return encodeToken({
      schema: 1,
      bindingId: binding.bindingId,
      poolId: binding.poolId,
      skillId: binding.skillId,
      name: binding.name,
      domainId: binding.domainId,
      version: binding.version,
    });
  }

  async function resolve(name: string, reference: string): Promise<FixedReadSelection> {
    if (isOpaqueSkillVersionToken(reference)) {
      const token = decodeToken(reference);
      if (token.name !== name) throw invalid('opaque skill version token belongs to a different skill generation');
      return selectionFromBinding(await requireBinding(token));
    }
    const record = await read();
    const route = await poolRoute();
    if (route.source !== 'domain') {
      return {
        source: route.source,
        version: reference as VersionId,
        prefix: name,
        repositoryDir: route.repositoryDir,
        ...(route.originalRepositoryDir !== undefined
          ? { originalRepositoryDir: route.originalRepositoryDir } : {}),
      };
    }
    const matches = record.bindings.filter(binding => binding.name === name
      && binding.version === reference && binding.poolId === route.poolId);
    if (matches.length > 1) {
      throw invalid(`raw domain version reference is ambiguous for "${name}"`);
    }
    if (matches.length === 0) {
      // domain 路由出现前的 raw 引用仍归原整池 owner；绝不按同名新世代追认。
      return {
        source: route.archiveRepositoryDir === undefined ? 'legacy' : 'archive',
        version: reference as VersionId,
        prefix: name,
        repositoryDir: route.archiveRepositoryDir ?? route.repositoryDir,
        ...(route.archiveRepositoryDir !== undefined
          ? { originalRepositoryDir: route.originalRepositoryDir } : {}),
      };
    }
    // 精确绑定的 domain raw 引用使用与 token 相同的世代核对。
    return selectionFromBinding(await requireBinding({
      schema: 1,
      bindingId: matches[0].bindingId,
      poolId: matches[0].poolId,
      skillId: matches[0].skillId,
      name: matches[0].name,
      domainId: matches[0].domainId,
      version: matches[0].version,
    }));
  }

  async function domainStoreRoute(route: PoolReadRoute, identity: {
    skillId: SkillId; domainId: DomainId; name: string;
  }): Promise<PoolReadRoute> {
    if (route.source !== 'domain' || route.poolId === null) {
      throw invalid('domain store route requested for a non-domain pool route');
    }
    const record = await read();
    const matches = record.bindings.filter(binding => binding.poolId === route.poolId
      && binding.skillId === identity.skillId && binding.domainId === identity.domainId
      && binding.name === identity.name);
    const repositories = new Set(matches.map(binding => binding.repositoryDir));
    if (repositories.size !== 1) {
      throw invalid(`domain generation has no unique persistent repository binding: ${identity.name}`);
    }
    return { ...route, repositoryDir: matches[0].repositoryDir };
  }

  async function activeDomainMember(route: PoolReadRoute, name: string) {
    if (route.source !== 'domain' || route.poolId === null) {
      throw invalid('active domain member requested for a non-domain pool route');
    }
    const registry = await domains.snapshot();
    if (registry.poolId !== route.poolId) {
      throw corrupt('domain pool route and domain registry have different poolId values');
    }
    return registry.members.find(member => member.state === 'active' && member.name === name) ?? null;
  }

  async function capturePoolView(route: PoolReadRoute): Promise<PoolView | null> {
    if (route.source !== 'domain' || route.poolId === null) {
      throw invalid('pool view requested for a non-domain pool route');
    }
    return domains.captureView(route.poolId);
  }

  /** 单次登记读取决定公开成员；视图存在后绝不回退到 active/head 选择。 */
  async function visibleDomainMember(route: PoolReadRoute, name: string): Promise<{
    member: DomainRegistryMember | PoolViewMember;
    version: VersionId | null;
  } | null> {
    if (route.source !== 'domain' || route.poolId === null) {
      throw invalid('visible domain member requested for a non-domain pool route');
    }
    const registry = await domains.snapshot();
    if (registry.poolId !== route.poolId) {
      throw corrupt('domain pool route and domain registry have different poolId values');
    }
    if (registry.currentView !== undefined) {
      const member = registry.currentView.members.find(candidate => candidate.name === name);
      return member === undefined ? null : { member, version: member.version };
    }
    const member = registry.members.find(candidate => candidate.state === 'active' && candidate.name === name);
    return member === undefined ? null : { member, version: null };
  }

  return {
    poolRoute,
    bindPoolRoute,
    bindDomainVersion,
    bindMigrationDomainVersion,
    issueDomainToken,
    resolve,
    domainStoreRoute,
    activeDomainMember,
    capturePoolView,
    visibleDomainMember,
  };
}

export type SkillVersionRefStore = ReturnType<typeof createSkillVersionRefStore>;
