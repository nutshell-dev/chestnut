/**
 * Phase 2336 Step F-3: create or reopen one independently owned skill domain.
 * The caller authorizes only domainParent; all physical paths derive from stable IDs.
 */
import * as path from 'path';
import type { AuditLog } from '../audit/index.js';
import type { FileSystem } from '../fs/index.js';
import type { VersionStore } from '../version-store/index.js';
import type { DomainId, PoolId } from './domain-types.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from './version-store-access.js';

export const SKILL_DOMAIN_CONTENT_PREFIX = 'content' as const;

export interface SkillDomainPaths {
  domainDir: string;
  repositoryDir: string;
  workspaceParent: string;
  contentPrefix: typeof SKILL_DOMAIN_CONTENT_PREFIX;
}

export interface SkillDomainFactoryOptions {
  /** Caller-authorized parent. Callers never supply a repository/workspace path. */
  domainParent: string;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
  /** 测试注入；生产为空，用真实 VersionStore。 */
  versionStore?: VersionStoreAccess;
}

export interface OpenSkillDomainInput {
  poolId: PoolId;
  domainId: DomainId;
  /** A persisted identity is mandatory when adopting an already ready domain. */
  expectedRepositoryId?: string;
  /** True only while executing a durable create intent for this exact generation. */
  create: boolean;
  /** Re-entry of that same create intent; an unexpected ready repository is otherwise rejected. */
  resumeCreation?: boolean;
}

export interface SkillDomain extends SkillDomainPaths {
  repositoryId: string;
  store: VersionStore;
}

function requireIdSegment(value: string, kind: 'pool' | 'domain'): string {
  const pattern = kind === 'pool' ? /^pool-[a-z0-9-]+$/ : /^domain-[a-z0-9-]+$/;
  if (!pattern.test(value) || value.includes('..') || value.endsWith('-')) {
    throw new Error(`invalid skill ${kind} id for physical path: ${JSON.stringify(value)}`);
  }
  return value;
}

export function planSkillDomain(
  domainParent: string,
  poolId: PoolId,
  domainId: DomainId,
): SkillDomainPaths {
  if (!path.isAbsolute(domainParent) || path.normalize(domainParent) !== domainParent) {
    throw new Error(`skill domainParent must be a normalized absolute path: ${domainParent}`);
  }
  const domainDir = path.join(
    domainParent,
    requireIdSegment(poolId, 'pool'),
    requireIdSegment(domainId, 'domain'),
  );
  return {
    domainDir,
    repositoryDir: path.join(domainDir, 'repository'),
    workspaceParent: path.join(domainDir, 'workspaces'),
    contentPrefix: SKILL_DOMAIN_CONTENT_PREFIX,
  };
}

async function inspectReady(
  options: SkillDomainFactoryOptions,
  paths: SkillDomainPaths,
) {
  const access = options.versionStore ?? REAL_VERSION_STORE_ACCESS;
  const inspection = await access.inspectRepository({
    repositoryDir: paths.repositoryDir,
    fs: options.fsFactory(paths.repositoryDir),
  });
  if (inspection.kind !== 'ready') return inspection;
  return inspection;
}

export async function openSkillDomain(
  options: SkillDomainFactoryOptions,
  input: OpenSkillDomainInput,
): Promise<SkillDomain> {
  const access = options.versionStore ?? REAL_VERSION_STORE_ACCESS;
  const paths = planSkillDomain(options.domainParent, input.poolId, input.domainId);
  const before = await inspectReady(options, paths);
  if (before.kind !== 'absent' && before.kind !== 'ready') {
    throw new Error(`skill domain repository is ${before.kind}; manual recovery required: ${paths.repositoryDir}`);
  }
  if (before.kind === 'ready' && input.expectedRepositoryId === undefined
      && !(input.create && input.resumeCreation === true)) {
    throw new Error(`refusing to adopt an unidentified existing skill domain: ${paths.repositoryDir}`);
  }
  if (before.kind === 'ready' && input.expectedRepositoryId !== undefined
      && before.repositoryId !== input.expectedRepositoryId) {
    throw new Error(`skill domain repository identity mismatch: ${paths.repositoryDir}`);
  }
  if (before.kind === 'absent' && !input.create) {
    throw new Error(`skill domain repository is absent: ${paths.repositoryDir}`);
  }
  if (before.kind === 'absent' && input.expectedRepositoryId !== undefined) {
    throw new Error(`persisted skill domain identity exists but repository is absent: ${paths.repositoryDir}`);
  }

  // createVersionStore re-observes under its initialization lock. The second public
  // inspection below is deliberate: an initialization race must still yield one
  // ready repository whose persisted identity matches this generation.
  const store = await access.openStore({
    repositoryDir: paths.repositoryDir,
    workspaceParent: paths.workspaceParent,
    fs: options.fsFactory(paths.repositoryDir),
    audit: options.audit,
    openMode: before.kind === 'absent' ? 'create-if-absent' : 'existing',
  });
  const after = await inspectReady(options, paths);
  if (after.kind !== 'ready') {
    throw new Error(`skill domain did not reopen as ready after creation race: ${paths.repositoryDir}`);
  }
  if (input.expectedRepositoryId !== undefined && after.repositoryId !== input.expectedRepositoryId) {
    throw new Error(`skill domain identity changed during open: ${paths.repositoryDir}`);
  }
  return { ...paths, repositoryId: after.repositoryId, store };
}
