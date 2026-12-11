/**
 * Phase 1919 Step B: dispatch 技能版本服务（SkillVersions 实现）。
 *
 * 职责边界：
 * - 本服务 own：技能名校验、迁移/baseline、固定版本物化投影、import 与分支编辑
 *   事务（begin/submit/retry/cancel/status/history）的编排、迁移状态/技能清单/
 *   事务记录持久化（stateDir）。
 * - VersionStore own：git 分支/提交/CAS/导出/操作记录（发布结果唯一权威；
 *   业务事务的 saved 未决状态经稳定 publishOperationId + inspectOperation 对账重建）。
 * - edit-store own：编辑事务记录的持久化/校验（editId 由 requestId 确定性派生）。
 * - 既有 registry own：SKILL.md 元信息解析与上下文格式化（本服务固定版本后调用）。
 *
 * 读取权威 = published ref + 不可变提交；库根工作区与 stateDir 共享投影都不是
 * 公开读取来源。每次公开读取固定一次 head，经 exportVersion 到按次隔离临时目录
 * 后解析并清理；旧 projection 文件仍由 legacy 写路径保留维护，dirty live 永不漏入。
 */

import * as path from 'path';
import { copyDirAbsolute, isFileNotFound, type FileSystem } from '../fs/index.js';
import type { AuditLog } from '../audit/index.js';
import { formatErr, newUuid, sha256Hex } from '../node-utils/index.js';
import {
  createVersionStore,
  inspectVersionRepository,
  VersionStoreError,
  type PublishResult,
  type RepositoryInspection,
  type VersionId,
  type VersionStore,
  type VersionStoreOptions,
} from '../version-store/index.js';
import { parseFrontmatterFrame } from '../messaging/index.js';
import { withSkillStateLock } from './state-lock.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import {
  createSkillEditStore,
  SKILL_EDITS_DIR,
  skillEditId,
  type SkillEditRecord,
  type SkillEditStore,
} from './edit-store.js';
import {
  exportFixedSkillVersion,
  fixedReadError,
  formatFixedPoolForContext,
  readFixedSkill,
  withRoutedStore,
  type FixedReadDependencies,
  type FixedReadStore,
} from './fixed-read.js';
import { formatDomainPoolForContext } from './pool-view.js';
import { createSkillDomainWriter, type SkillDomainWriter } from './domain-write.js';
import {
  createSkillVersionRefStore,
  type FixedReadSelection,
  type PoolReadRoute,
  type SkillVersionRefStore,
} from './version-ref.js';
import {
  SkillVersionError,
  type AmendEditBasisInput,
  type BeginEditInput,
  type ExportSkillVersionInput,
  type ImportSkillInput,
  type PublishedSkill,
  type RetryEditInput,
  type SkillBasis,
  type SkillEditHandle,
  type SkillEditInfo,
  type SkillHistoryEntry,
  type SkillPublishResult,
  type SkillVersions,
  type SubmitEditResult,
} from './version-types.js';
import { REAL_VERSION_STORE_ACCESS, type VersionStoreAccess } from './version-store-access.js';

/** dispatch 技能名：扁平 kebab 目录名（版本库顶层前缀，不含嵌套/命名空间段） */
const SKILL_DIR_NAME_PATTERN = /^[a-z0-9-]+$/;
/** publish metadata 上限与 VersionStore 对齐（basis 序列化后不得超过） */
const MAX_BASIS_CHARS = 16_000;

/**
 * Phase 1923 Step C：不得作为成功发布依据的占位身份（Phase 1922 业务决策冻结）。
 * 依据是发布前置条件——未归因占位（attribution 解析失败的明确标记）不得完成
 * publish；发布前 typed 拒绝、候选保留，补依据后重提。
 */
const UNPUBLISHABLE_BASIS_ACTORS: ReadonlySet<string> = new Set(['unattributed', 'unspecified']);

/** 依据准入判定：reason 非空白且 actor 可归因（非占位身份，大小写/首尾空白不敏感） */
function isPublishableBasis(basis: SkillBasis): boolean {
  return basis.reason.trim() !== '' && !UNPUBLISHABLE_BASIS_ACTORS.has(basis.actor.trim().toLowerCase());
}

const STATE_FILE = 'state.json';
const IMPORTS_DIR = 'imports';
const PROJECTION_DIR = 'projection';
const PROJECTION_MANIFEST = 'projection-manifest.json';
const TMP_DIR = 'tmp';
const TRASH_DIR = 'trash';

/** 旧发布协议活动工件（在场 = 有未完成旧事务，必须先恢复，不能盲目 baseline） */
const LEGACY_STAGING_PREFIX = '.skill-staging-';
const LEGACY_TRASH_PREFIX = '.skill-trash-';
const LEGACY_SRCSNAP_PREFIX = '.skill-srcsnap-';
const LEGACY_PUBLISH_MARKER = '.skill-publishing';
const LEGACY_COMMIT_PROOF = '.skill-committed';
const LEGACY_CLAIM_SUFFIX = '.installing';

interface MigrationState {
  schema: 1;
  phase: 'migrating' | 'ready';
  migrationId: string;
  /** 迁移源树内容校验（逐文件 sha256 的聚合 hash；空树为 null） */
  contentSha256: string | null;
  at: string;
  skills: string[];
}

interface ServiceState {
  schema: 1;
  migration: MigrationState | null;
  /** 版本库顶层技能清单（baseline 建立，import 新技能追加；不参与删除） */
  skills: string[];
}

interface ProjectionManifest {
  version: string;
  skills: Record<string, string>;
}

/**
 * import 操作记录（服务级幂等键）：保存完成、发布未决时 prepared 落盘；
 * 发布结果确定后 completed。重放/重启以记录输入续作，返回首次操作事实
 * （发布成功后 published 已推进，不能靠重放 begin/save 重建原始基准）。
 */
interface ImportRecord {
  schema: 1;
  operationId: string;
  skill: string;
  /** basis 序列化原文（重放逐字比较，不只比 hash） */
  metadata: string;
  expected: string | null;
  candidate: string;
  status: 'prepared' | 'completed';
  result?: SkillPublishResult;
}

export interface SkillVersionsOptions {
  /** dispatch 版本库根绝对路径（独立 Git 根；亦为旧 live 目录） */
  repositoryDir: string;
  /** 候选编辑工作区 parent 绝对路径（clawspace 内隐藏目录） */
  workspaceParent: string;
  /** 服务状态目录绝对路径（clawspace 内隐藏目录） */
  stateDir: string;
  /** 新协议状态根绝对路径 */
  routingDir: string;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
}

function validateSkillName(name: string): string {
  if (typeof name !== 'string' || !SKILL_DIR_NAME_PATTERN.test(name)) {
    throw new SkillVersionError(
      'invalid_argument',
      `skill name must match ${SKILL_DIR_NAME_PATTERN.source}: ${JSON.stringify(name)}`,
    );
  }
  return name;
}

function validateBasis(basis: SkillBasis): string {
  if (
    basis === null || typeof basis !== 'object' ||
    typeof basis.actor !== 'string' || basis.actor.length === 0 ||
    typeof basis.reason !== 'string' || basis.reason.length === 0 ||
    !Array.isArray(basis.sourceRefs) || !basis.sourceRefs.every(r => typeof r === 'string')
  ) {
    throw new SkillVersionError('invalid_argument', 'basis must have non-empty actor/reason and string[] sourceRefs');
  }
  const metadata = JSON.stringify({ actor: basis.actor, reason: basis.reason, sourceRefs: basis.sourceRefs });
  if (metadata.length > MAX_BASIS_CHARS) {
    throw new SkillVersionError('invalid_argument', `basis exceeds ${MAX_BASIS_CHARS} chars when serialized`);
  }
  return metadata;
}

/** 迁移内容校验：逐文件 sha256 聚合（字节级，含 mode 位；symlink 按目标串） */
async function hashTree(rootFs: FileSystem, rel: string, lines: string[]): Promise<void> {
  const entries = await rootFs.list(rel, { includeDirs: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const p = rel === '.' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory) {
      await hashTree(rootFs, p, lines);
    } else {
      const st = await rootFs.stat(p);
      const buf = rootFs.readBytesSync(p, 0, st.size);
      lines.push(`${p}:${st.size}:${sha256Hex(buf.toString('base64'))}`);
    }
  }
}

export class SkillVersionService implements SkillVersions {
  private constructor(
    private readonly opts: SkillVersionsOptions,
    private readonly store: VersionStore | null,
    private readonly stateFs: FileSystem,
    private readonly editStore: SkillEditStore,
    private state: ServiceState,
    private readonly versionRefs: SkillVersionRefStore,
    private readonly versionStore: VersionStoreAccess,
  ) {}

  private domainWriterInstance: SkillDomainWriter | undefined;

  private domainWriter(): SkillDomainWriter {
    return this.domainWriterInstance ??= createSkillDomainWriter({
      binding: {
        repositoryDir: this.opts.repositoryDir,
        workspaceParent: this.opts.workspaceParent,
        stateDir: this.opts.stateDir,
        routingDir: this.opts.routingDir,
      },
      fsFactory: this.opts.fsFactory,
      audit: this.opts.audit,
      versionRefs: this.versionRefs,
      versionStore: this.versionStore,
    });
  }

  /** internals 仅供测试注入（@internal，不经 index.ts 导出）。 */
  static async create(
    opts: SkillVersionsOptions,
    internals: { versionStore?: VersionStoreAccess } = {},
  ): Promise<SkillVersionService> {
    if (!path.isAbsolute(opts.repositoryDir) || !path.isAbsolute(opts.workspaceParent)
        || !path.isAbsolute(opts.stateDir) || !path.isAbsolute(opts.routingDir)) {
      throw new SkillVersionError('invalid_argument', 'repositoryDir/workspaceParent/stateDir/routingDir must be absolute paths');
    }
    const versionRefs = createSkillVersionRefStore({
      routingDir: opts.routingDir,
      legacyRepositoryDir: opts.repositoryDir,
      fsFactory: opts.fsFactory,
      audit: opts.audit,
    });
    // 持久路由先于普通 store open：archive 绝不能进入 createVersionStore 的
    // resume/upgrade 写路径；domain 也只读取自己的独立库。
    const route = await versionRefs.poolRoute();
    // F-4: marker 占住的旧 live 三路径绝不打开或补建；历史业务记录只读其档案。
    const stateDir = route.archiveStateDir ?? opts.stateDir;
    const stateFs = opts.fsFactory(stateDir);
    if (route.source === 'legacy') {
      await stateFs.ensureDir(IMPORTS_DIR);
      await stateFs.ensureDir(SKILL_EDITS_DIR);
      await stateFs.ensureDir(PROJECTION_DIR);
      await stateFs.ensureDir(TMP_DIR);
      await stateFs.ensureDir(TRASH_DIR);
    }
    let store: VersionStore | null = null;
    let state: ServiceState;
    if (route.source === 'legacy') {
      const repoFs = opts.fsFactory(opts.repositoryDir);
      let inspected: RepositoryInspection;
      try {
        // 旧整池协议路径：不经 VersionStoreAccess，旧协议由集成测试用真实 VersionStore 验证，J0 退役。
        inspected = await inspectVersionRepository({ repositoryDir: opts.repositoryDir, fs: repoFs });
      } catch (e) {
        throw new SkillVersionError(
          'store_error',
          `version repository observation failed: ${formatErr(e)}`,
          {
            cause: e,
            evidence: e instanceof VersionStoreError ? e.context.evidence : [formatErr(e)],
          },
        );
      }
      const opened = await SkillVersionService.openState(opts, stateFs, repoFs, inspected);
      state = opened.state;
      try {
        // 旧整池协议路径：不经 VersionStoreAccess，旧协议由集成测试用真实 VersionStore 验证，J0 退役。
        store = await createVersionStore({
          repositoryDir: opts.repositoryDir,
          workspaceParent: opts.workspaceParent,
          fs: repoFs,
          audit: opts.audit,
          openMode: opened.openMode,
        });
      } catch (e) {
        throw new SkillVersionError(
          'store_error',
          `version repository open failed: ${formatErr(e)}`,
          {
            cause: e,
            evidence: e instanceof VersionStoreError ? e.context.evidence : [formatErr(e)],
          },
        );
      }
    } else {
      const existing = await SkillVersionService.readState(stateFs);
      if (existing === null) {
        throw new SkillVersionError(
          'baseline_failed',
          `${route.source} read route has no existing version service state; manual recovery required`,
        );
      }
      state = existing;
    }
    const service = new SkillVersionService(
      opts,
      store,
      stateFs,
      createSkillEditStore(stateFs, opts.repositoryDir),
      state,
      versionRefs,
      internals.versionStore ?? REAL_VERSION_STORE_ACCESS,
    );
    await service.finishBaselineIfNeeded();
    await service.syncProjection();
    return service;
  }

  private legacyStore(): VersionStore {
    if (this.store === null) {
      throw new SkillVersionError(
        'invalid_argument',
        'legacy pool writes are unavailable on an archive/domain read route',
      );
    }
    return this.store;
  }

  /** 仅旧 prefix 状态机调用；domain 业务写在独立 SkillDomainWriter 中另行放行。 */
  private async requireLegacyWriteRoute(): Promise<void> {
    const route = await this.versionRefs.poolRoute();
    if (route.source !== 'legacy' || this.store === null) {
      throw new SkillVersionError(
        'invalid_argument',
        'domain pool writes remain disabled (cutover_read); enable-writes is a later, separately authorized step',
      );
    }
  }

  private fixedDeps(): FixedReadDependencies {
    return {
      routingDir: this.opts.routingDir,
      workspaceParent: this.opts.workspaceParent,
      fsFactory: this.opts.fsFactory,
      audit: this.opts.audit,
      legacyStore: this.store,
      versionStore: this.versionStore,
    };
  }

  private async selectPublished(name: string): Promise<{
    published: PublishedSkill;
    selection: FixedReadSelection;
  }> {
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain') {
      const poolId = route.poolId;
      if (poolId === null) throw new SkillVersionError('store_error', 'domain route lacks poolId');
      const visible = await this.versionRefs.visibleDomainMember(route, name);
      if (visible === null) {
        throw new SkillVersionError('not_found', `dispatch skill "${name}" has no published version`);
      }
      const { member } = visible;
      const domainRoute = await this.versionRefs.domainStoreRoute(route, member);
      const issue = async (version: VersionId) => {
        const selection = {
          source: 'domain',
          version,
          prefix: 'content',
          repositoryDir: domainRoute.repositoryDir,
          poolId,
          skillId: member.skillId,
          domainId: member.domainId,
        } satisfies FixedReadSelection & { poolId: NonNullable<PoolReadRoute['poolId']> };
        const sourceVersion = await this.versionRefs.issueDomainToken(selection, name);
        return { published: { name, sourceVersion }, selection };
      };
      if (visible.version !== null) return issue(visible.version);
      // 兼容尚无 PoolView 的 Step D 登记；首个视图建立后此分支不可达。
      return withRoutedStore(domainRoute, this.fixedDeps(), async store => {
        const head = await store.readPublished();
        const revision = await store.pathRevision(head, 'content');
        if (revision === null) {
          throw new SkillVersionError('not_found', `dispatch skill "${name}" has no published version`);
        }
        return issue(revision);
      });
    }
    return withRoutedStore(route, this.fixedDeps(), async store => {
      // 单次公开选择只固定一次整池 head；path revision 与该 head 同源。
      const head = await store.readPublished();
      const revision = await store.pathRevision(head, name);
      if (revision === null) {
        throw new SkillVersionError('not_found', `dispatch skill "${name}" has no published version`);
      }
      return {
        published: { name, sourceVersion: revision as string },
        selection: {
          source: route.source,
          version: revision,
          prefix: name,
          repositoryDir: route.repositoryDir,
          ...(route.originalRepositoryDir !== undefined
            ? { originalRepositoryDir: route.originalRepositoryDir } : {}),
        },
      };
    });
  }

  // ========================================================================
  // 迁移 / baseline（一次性；旧 live 树 → 版本库；已有库只验证不覆盖）
  // ========================================================================

  private static async readState(stateFs: FileSystem): Promise<ServiceState | null> {
    let raw: string;
    try {
      raw = await stateFs.read(STATE_FILE);
    } catch (e) {
      if (isFileNotFound(e)) return null;
      throw e;
    }
    const parsed = JSON.parse(raw) as ServiceState;
    if (parsed === null || typeof parsed !== 'object' || parsed.schema !== 1 || !Array.isArray(parsed.skills)) {
      throw new SkillVersionError('baseline_failed', `corrupt version service state: ${STATE_FILE}`);
    }
    return parsed;
  }

  private async writeState(): Promise<void> {
    await withSkillStateLock(this.stateFs, async () => {
      // 锁内重读磁盘并并集合并：skills 只增不减，并集即多实例正确收敛；
      // migration 段以内存为准（baseline 状态机不在多实例间漂移）。
      // 磁盘损坏 → readState loud（baseline_failed），绝不覆盖证据。
      const disk = await SkillVersionService.readState(this.stateFs);
      if (disk !== null) {
        const merged = new Set<string>(disk.skills);
        for (const s of this.state.skills) merged.add(s);
        this.state.skills = [...merged].sort((a, b) => a.localeCompare(b));
      }
      await this.stateFs.writeAtomic(STATE_FILE, JSON.stringify(this.state, null, 2));
    });
  }

  private static async openState(
    opts: SkillVersionsOptions,
    stateFs: FileSystem,
    repoFs: FileSystem,
    inspected: RepositoryInspection,
  ): Promise<{ state: ServiceState; openMode: VersionStoreOptions['openMode'] }> {
    const existing = await SkillVersionService.readState(stateFs);
    if (inspected.kind === 'incompatible') {
      throw new SkillVersionError(
        'baseline_failed',
        `version repository is incompatible: ${inspected.reason}; manual recovery required (not overwriting)`,
        { cause: new Error(inspected.reason), evidence: inspected.evidence },
      );
    }
    if (existing !== null) {
      const migrating = existing.migration !== null && existing.migration.phase === 'migrating';
      if (inspected.kind === 'absent') {
        if (!migrating) {
          throw new SkillVersionError(
            'baseline_failed',
            'version service state exists but repository is absent; manual recovery required (not overwriting)',
          );
        }
        // A prior non-durable first-state receipt must be confirmed before Git creation.
        // Reuse the persisted migrationId and backup; never replace either with a new baseline.
        try {
          stateFs.syncSync(STATE_FILE);
          stateFs.syncSync('.');
        } catch (e) {
          throw new SkillVersionError(
            'store_error',
            `migrating version service state durability confirmation failed: ${formatErr(e)}`,
            { cause: e, evidence: [`state=${STATE_FILE}`, formatErr(e)] },
          );
        }
        await repoFs.ensureDir('.');
        return { state: existing, openMode: 'create-if-absent' };
      }
      return { state: existing, openMode: 'existing' };
    }
    if (inspected.kind !== 'absent') {
      // Repository facts without this service's migration basis are never adopted as a fresh baseline.
      throw new SkillVersionError(
        'baseline_failed',
        `version repository is ${inspected.kind} without migration state; manual recovery required (not overwriting)`,
        { evidence: 'evidence' in inspected ? inspected.evidence : [] },
      );
    }

    // Observation is complete and write-free; only the fresh-absent path may create the root.
    await repoFs.ensureDir('.');

    // ---- 全新 baseline：发现旧活动工件则阻断（不能绕过，先恢复旧事务） ----
    const blocked = await SkillVersionService.scanLegacyArtifacts(repoFs);
    if (blocked.length > 0) {
      opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_MIGRATION_BLOCKED,
        `dir=${opts.repositoryDir}`,
        `evidence=${blocked.join(',')}`,
      );
      throw new SkillVersionError(
        'migration_blocked',
        `dispatch skill directory has in-flight legacy publish artifacts; recover or remove them before versioning: ${blocked.join(', ')}`,
        { evidence: blocked },
      );
    }

    // 盘点旧 live 树（非隐藏目录且含 SKILL.md）；内容校验随迁移记录持久化
    const skills: string[] = [];
    const entries = (await repoFs.list('.', { includeDirs: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory || entry.name.startsWith('.')) continue;
      validateSkillName(entry.name);
      if (await repoFs.exists(`${entry.name}/SKILL.md`)) {
        skills.push(entry.name);
      }
    }
    let contentSha256: string | null = null;
    if (skills.length > 0) {
      const lines: string[] = [];
      for (const name of skills) {
        await hashTree(repoFs, name, lines);
      }
      contentSha256 = sha256Hex(lines.join('\n'));
    }

    // 迁移备份：旧状态字节完整保存（可回滚），再建立版本库
    const migrationId = newUuid();
    if (skills.length > 0) {
      await copyDirAbsolute(opts.repositoryDir, path.join(opts.stateDir, `migration-backup-${migrationId}`));
    }
    const state: ServiceState = {
      schema: 1,
      migration: { schema: 1, phase: 'migrating', migrationId, contentSha256, at: new Date().toISOString(), skills },
      skills,
    };
    // 状态先于 createVersionStore 落盘且必须确认 durable：未确认时当轮不得建库。
    const receipt = await stateFs.writeAtomic(STATE_FILE, JSON.stringify(state, null, 2));
    if (receipt.kind !== 'durable') {
      throw new SkillVersionError(
        'store_error',
        `initial migration state is visible but not durable (${receipt.kind})`,
        {
          cause: receipt.error,
          evidence: [`state=${STATE_FILE}`, `receipt=${receipt.kind}`, formatErr(receipt.error)],
        },
      );
    }
    return { state, openMode: 'create-if-absent' };
  }

  /** 旧活动工件扫描：staging/trash/srcsnap 隐藏目录、claim、技能内 marker/proof */
  private static async scanLegacyArtifacts(repoFs: FileSystem): Promise<string[]> {
    const evidence: string[] = [];
    const entries = (await repoFs.list('.', { includeDirs: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        entry.name.startsWith(LEGACY_STAGING_PREFIX) ||
        entry.name.startsWith(LEGACY_TRASH_PREFIX) ||
        entry.name.startsWith(LEGACY_SRCSNAP_PREFIX) ||
        entry.name.endsWith(LEGACY_CLAIM_SUFFIX)
      ) {
        evidence.push(entry.name);
        continue;
      }
      if (entry.isDirectory && !entry.name.startsWith('.')) {
        if (await repoFs.exists(`${entry.name}/${LEGACY_PUBLISH_MARKER}`)) {
          evidence.push(`${entry.name}/${LEGACY_PUBLISH_MARKER}`);
        }
        if (await repoFs.exists(`${entry.name}/${LEGACY_COMMIT_PROOF}`)) {
          evidence.push(`${entry.name}/${LEGACY_COMMIT_PROOF}`);
        }
      }
    }
    return evidence;
  }

  /**
   * baseline 发布（幂等续作）：逐技能独立候选 + prefix 条件发布（候选只许触碰
   * 该技能子树）。operationId 由 migrationId 确定性派生——重放返回首次操作事实，
   * 不重建 baseline；已发布 prefix（路径基准非空）直接跳过，断点续迁不重来。
   */
  private async finishBaselineIfNeeded(): Promise<void> {
    if (this.store === null) return;
    const migration = this.state.migration;
    if (migration === null || migration.phase !== 'migrating') return;

    for (const name of migration.skills) {
      const published = await this.legacyStore().readPublished();
      if ((await this.legacyStore().pathRevision(published, name)) !== null) continue; // 此前断点已发布
      const ws = await this.legacyStore().begin({ operationId: `baseline-${migration.migrationId}-begin-${name}`, base: published });
      const dest = path.join(ws.path, name);
      await copyDirAbsolute(path.join(this.opts.repositoryDir, name), dest);
      const candidate = await this.legacyStore().save({
        workspaceId: ws.id,
        operationId: `baseline-${migration.migrationId}-save-${name}`,
        message: `baseline migration ${migration.migrationId}: ${name}`,
      });
      const result = await this.legacyStore().publish({
        operationId: `baseline-${migration.migrationId}-publish-${name}`,
        candidate,
        prefix: name,
        expectedPathRevision: null,
        metadata: JSON.stringify({ actor: 'skill-version-migration', reason: `baseline ${migration.migrationId}`, sourceRefs: [] }),
      });
      if (result.kind !== 'published') {
        throw new SkillVersionError(
          'baseline_failed',
          `baseline publish for "${name}" did not complete: ${result.kind}; repository preserved for recovery`,
        );
      }
    }
    migration.phase = 'ready';
    await this.writeState();
    this.opts.audit.write(
      SKILL_AUDIT_EVENTS.VERSION_BASELINE_CREATED,
      `dir=${this.opts.repositoryDir}`,
      `migration=${migration.migrationId}`,
      `skills=${migration.skills.length}`,
    );
  }

  // ========================================================================
  // 固定版本物化投影（exportVersion 只读固定 commit；dirty live 不漏入读取）
  // ========================================================================

  private projectionRel(name: string): string {
    return `${PROJECTION_DIR}/${name}`;
  }

  projectionAbs(name: string): string {
    return path.join(this.opts.stateDir, PROJECTION_DIR, name);
  }

  private async readProjectionManifest(): Promise<ProjectionManifest> {
    try {
      const raw = await this.stateFs.read(PROJECTION_MANIFEST);
      const parsed = JSON.parse(raw) as ProjectionManifest;
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.version === 'string' && parsed.skills !== null) {
        return parsed;
      }
    } catch (e) {
      if (!isFileNotFound(e)) {
        this.opts.audit.write(SKILL_AUDIT_EVENTS.VERSION_SYNC_FAILED, `dir=${this.opts.repositoryDir}`, `reason=manifest_${formatErr(e)}`);
      }
    }
    return { version: '', skills: {} };
  }

  /**
   * 投影同步：published 版本变化时逐技能重物化。投影是服务私有派生物
   * （清单按 published 版本判新）；导出/落位失败保留旧投影并 audit，
   * 清单不推进（下次重试），绝不把 live 工作区字节当已发布内容。
   *
   * Phase 1921 Step C：技能集合从 published tree 派生（Git 是唯一索引权威），
   * 不依赖可被多实例整文件覆盖的 state 清单——任一实例（含重启/投影删除后）
   * 都能看到完整已发布集合。
   */
  private async syncProjection(): Promise<void> {
    // projection 磁盘文件保留并继续由旧写路径维护，但公开读取不再消费它。
    if (this.store === null) return;
    const published = await this.legacyStore().readPublished();
    const manifest = await this.readProjectionManifest();
    if (manifest.version === (published as string)) return;

    const names: string[] = [];
    for (const name of await this.legacyStore().listPrefixes(published)) {
      try {
        names.push(validateSkillName(name));
      } catch {
        this.opts.audit.write(
          SKILL_AUDIT_EVENTS.VERSION_SYNC_FAILED,
          `dir=${this.opts.repositoryDir}`,
          `skill=${name}`,
          'reason=invalid_prefix_in_published_tree',
        );
      }
    }

    for (const name of names) {
      const rev = await this.legacyStore().pathRevision(published, name);
      if (rev === null) continue; // 尚未发布（baseline 中途），保持旧投影
      if (manifest.skills[name] === (rev as string)) continue;
      const tmpRel = `${TMP_DIR}/${name}-${newUuid()}`;
      const tmpAbs = path.join(this.opts.stateDir, tmpRel);
      try {
        await this.legacyStore().exportVersion(published, name, tmpAbs);
        // swap：旧投影入 trash → 新投影落位 → 清理 trash（rename 短窗，崩溃留 trash 证据）
        const liveRel = this.projectionRel(name);
        if (await this.stateFs.exists(liveRel)) {
          const trashRel = `${TRASH_DIR}/${name}-${newUuid()}`;
          await this.stateFs.moveDir(liveRel, trashRel);
          try {
            await this.stateFs.moveDir(tmpRel, liveRel);
          } catch (e) {
            await this.stateFs.moveDir(trashRel, liveRel).catch(() => undefined); // 恢复旧投影
            throw e;
          }
          await this.stateFs.removeDir(trashRel).catch(() => undefined); // 残留 trash 下次收敛
        } else {
          await this.stateFs.moveDir(tmpRel, liveRel);
        }
        manifest.skills[name] = rev as string;
      } catch (e) {
        this.opts.audit.write(
          SKILL_AUDIT_EVENTS.VERSION_SYNC_FAILED,
          `dir=${this.opts.repositoryDir}`,
          `skill=${name}`,
          `reason=${formatErr(e)}`,
        );
        await this.stateFs.removeDir(tmpRel).catch(() => undefined);
        return; // 清单不推进：下次重试；已发布事实不受影响
      }
    }
    manifest.version = published as string;
    await this.stateFs.writeAtomic(PROJECTION_MANIFEST, JSON.stringify(manifest, null, 2));
  }

  // ========================================================================
  // 固定版本读取（全部消费者的唯一入口）
  // ========================================================================

  async readPublished(name: string): Promise<PublishedSkill> {
    validateSkillName(name);
    return (await this.selectPublished(name)).published;
  }

  async loadPublished(name: string): Promise<string> {
    validateSkillName(name);
    const { selection } = await this.selectPublished(name);
    return readFixedSkill(selection, this.fixedDeps());
  }

  async formatPublishedForContext(): Promise<string> {
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain') {
      return formatDomainPoolForContext(route, this.versionRefs, this.fixedDeps());
    }
    return withRoutedStore(route, this.fixedDeps(), async (store: FixedReadStore) => {
      // 枚举与所有正文共用同一固定整池 head。
      const head = await store.readPublished();
      const names: string[] = [];
      for (const name of await store.listPrefixes(head)) {
        try {
          names.push(validateSkillName(name));
        } catch {
          // 与旧 projection 同步一致：非法顶层前缀留审计，不进入技能摘要。
          this.opts.audit.write(
            SKILL_AUDIT_EVENTS.VERSION_SYNC_FAILED,
            `dir=${this.opts.repositoryDir}`,
            `skill=${name}`,
            'reason=invalid_prefix_in_published_tree',
          );
        }
      }
      return formatFixedPoolForContext(route, head, names, this.fixedDeps());
    });
  }

  // ========================================================================
  // import：分支保存 + 按技能路径条件发布（不覆盖他人已发布版本）
  // ========================================================================

  private importRecordPath(operationId: string): string {
    return `${IMPORTS_DIR}/${sha256Hex(`import:${operationId}`)}.json`;
  }

  private async readImportRecord(operationId: string): Promise<ImportRecord | null> {
    let raw: string;
    try {
      raw = await this.stateFs.read(this.importRecordPath(operationId));
    } catch (e) {
      if (isFileNotFound(e)) return null;
      throw e;
    }
    const r = JSON.parse(raw) as ImportRecord;
    const res = r.result as Partial<SkillPublishResult> | undefined;
    const validResult = res === undefined || (res !== null && typeof res === 'object' &&
      ((res.kind === 'published' && typeof (res as { version?: unknown }).version === 'string') ||
        (res.kind === 'conflict' && typeof (res as { current?: unknown }).current === 'string' &&
          typeof (res as { retainedCandidate?: unknown }).retainedCandidate === 'string')));
    if (
      r === null || typeof r !== 'object' || r.schema !== 1 ||
      typeof r.operationId !== 'string' || typeof r.skill !== 'string' ||
      typeof r.metadata !== 'string' || typeof r.candidate !== 'string' ||
      (r.expected !== null && typeof r.expected !== 'string') ||
      (r.status !== 'prepared' && r.status !== 'completed') ||
      (r.status === 'completed' && r.result === undefined) || !validResult
    ) {
      throw new SkillVersionError('store_error', `corrupt import record for operationId: ${operationId}`);
    }
    return r;
  }

  private async writeImportRecord(record: ImportRecord): Promise<void> {
    await this.stateFs.writeAtomic(this.importRecordPath(record.operationId), JSON.stringify(record, null, 2));
  }

  async importSkill(input: ImportSkillInput): Promise<SkillPublishResult> {
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain') {
      if (await this.readImportRecord(input.operationId) !== null) {
        throw new SkillVersionError('invalid_argument', 'legacy import operationId cannot be reused by a domain action');
      }
      return this.domainWriter().importSkill(input);
    }
    return this.importLegacySkill(input);
  }

  /** 旧 prefix 写分支原样保留；域分支不复用其中任何状态机。 */
  private async importLegacySkill(input: ImportSkillInput): Promise<SkillPublishResult> {
    await this.requireLegacyWriteRoute();
    if (typeof input.operationId !== 'string' || input.operationId.length === 0) {
      throw new SkillVersionError('invalid_argument', 'operationId must be a non-empty string');
    }
    const metadata = validateBasis(input.basis);
    if (!path.isAbsolute(input.source)) {
      throw new SkillVersionError('invalid_argument', `source must be an absolute path: ${input.source}`);
    }
    const name = validateSkillName(input.name);
    const sourceFs = this.opts.fsFactory(input.source);
    if (!(await sourceFs.exists('SKILL.md'))) {
      throw new SkillVersionError('invalid_argument', `source has no SKILL.md: ${input.source}`);
    }
    if (await sourceFs.exists('.git')) {
      // 版本库元数据绝不作为技能 payload 进入候选（反向：不把 .git 当 payload）
      throw new SkillVersionError('invalid_argument', `source must not contain a .git entry: ${input.source}`);
    }

    // 服务级幂等：记录在场 → 逐字校验输入未漂移（技能名/依据原文）→ 重放首次
    // 操作事实或以记录输入续作未决发布（store 记录亦幂等，双重保护）
    const existing = await this.readImportRecord(input.operationId);
    if (existing !== null) {
      if (existing.operationId !== input.operationId || existing.skill !== name || existing.metadata !== metadata) {
        throw new SkillVersionError('invalid_argument', 'operationId replayed with different import inputs');
      }
      if (existing.status === 'completed') {
        await this.syncProjection(); // 完成记录与投影推进间的崩溃窗口自愈
        return existing.result as SkillPublishResult;
      }
      const resumed = await this.legacyStore().publish({
        operationId: input.operationId,
        candidate: existing.candidate as VersionId,
        prefix: name,
        expectedPathRevision: existing.expected as VersionId | null,
        metadata,
      });
      return this.finalizeImport(existing, resumed);
    }

    const published = await this.legacyStore().readPublished();
    const expected = await this.legacyStore().pathRevision(published, name);
    const ws = await this.legacyStore().begin({ operationId: `${input.operationId}-begin`, base: published });
    const dest = path.join(ws.path, name);
    // 替换工作区内同名技能子树（候选只触碰该 prefix；source 只读，绝不改源）
    await this.opts.fsFactory(ws.path).removeDir(name).catch((e: unknown) => {
      if (!isFileNotFound(e)) throw e;
    });
    await copyDirAbsolute(input.source, dest);
    const candidate = await this.legacyStore().save({
      workspaceId: ws.id,
      operationId: `${input.operationId}-save`,
      message: `import ${name}\n\n${input.basis.reason}`,
    });

    // 保存完成、发布未决：prepared 先落盘（重放不依赖 begin/save 基准重建）
    const record: ImportRecord = {
      schema: 1,
      operationId: input.operationId,
      skill: name,
      metadata,
      expected: expected as string | null,
      candidate: candidate as string,
      status: 'prepared',
    };
    await this.writeImportRecord(record);

    const result = await this.legacyStore().publish({
      operationId: input.operationId,
      candidate,
      prefix: name,
      expectedPathRevision: expected,
      metadata,
    });
    return this.finalizeImport(record, result);
  }

  /** 发布结果落定：completed 记录 + 技能清单/审计/投影推进；busy 保持 prepared 可续作 */
  private async finalizeImport(record: ImportRecord, result: PublishResult): Promise<SkillPublishResult> {
    const name = record.skill;
    if (result.kind === 'published') {
      if (!this.state.skills.includes(name)) {
        this.state.skills.push(name);
        this.state.skills.sort();
      }
      await this.writeState();
      record.status = 'completed';
      record.result = { kind: 'published', version: result.version as string };
      await this.writeImportRecord(record);
      this.opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_IMPORT_PUBLISHED,
        `dir=${this.opts.repositoryDir}`,
        `skill=${name}`,
        `version=${result.version}`,
        `operationId=${record.operationId}`,
      );
      await this.syncProjection();
      return record.result;
    }
    if (result.kind === 'conflict') {
      record.status = 'completed';
      record.result = {
        kind: 'conflict',
        current: result.current as string,
        retainedCandidate: result.retainedCandidate as string,
      };
      await this.writeImportRecord(record);
      this.opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_IMPORT_CONFLICT,
        `dir=${this.opts.repositoryDir}`,
        `skill=${name}`,
        `current=${result.current}`,
        `candidate=${result.retainedCandidate}`,
        `operationId=${record.operationId}`,
      );
      return record.result;
    }
    // busy：CAS 有界重试耗尽，不伪造语义冲突；记录保持 prepared，重试续作
    return { kind: 'busy', operationId: result.operationId };
  }

  // ========================================================================
  // Phase 1919 Step C：技能分支编辑事务
  // （业务事务记录 own 状态机；发布权威唯一 = VersionStore 操作记录，
  //   saved 未决经稳定 publishOperationId + inspectOperation 对账重建）
  // ========================================================================

  private async requireEdit(editId: string): Promise<SkillEditRecord> {
    const record = await this.editStore.load(editId);
    if (record === null) {
      throw new SkillVersionError('not_found', `no such skill edit: ${editId}`);
    }
    return record;
  }

  private toInfo(record: SkillEditRecord): SkillEditInfo {
    return {
      editId: record.editId,
      requestId: record.requestId,
      skillName: record.skillName,
      base: record.base,
      basePathRevision: record.basePathRevision,
      candidate: record.candidate,
      status: record.status,
      parentEditId: record.parentEditId,
      publishOperationId: record.publishOperationId,
      version: record.version,
      current: record.current,
      basis: JSON.parse(record.metadata) as SkillBasis,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  private toHandle(record: SkillEditRecord): SkillEditHandle {
    if (record.workspaceId === null) {
      throw new SkillVersionError('store_error', `skill edit ${record.editId} has no workspace (status=${record.status})`);
    }
    return {
      editId: record.editId,
      skillName: record.skillName,
      path: path.join(this.opts.workspaceParent, record.workspaceId, record.skillName),
      base: record.base,
      basePathRevision: record.basePathRevision,
    };
  }

  /** 开工作区分支（幂等：operationId 确定性派生，store.begin 重放返回首次工作区） */
  private async openEditWorkspace(record: SkillEditRecord): Promise<void> {
    const ws = await this.legacyStore().begin({ operationId: `edit-begin-${record.editId}`, base: record.base as VersionId });
    record.workspaceId = ws.id;
    record.status = 'editing';
    record.updatedAt = new Date().toISOString();
    await this.editStore.save(record);
  }

  /**
   * begin 编排（fresh + 重放续作共用）：记录先于工作区落盘（preparing 可重建）；
   * 同 requestId 重放逐字校验输入后返回首次事实；preparing 中断记录补齐工作区。
   */
  private async beginEditInternal(
    input: BeginEditInput,
    metadata: string,
    parentEditId: string | null,
  ): Promise<SkillEditHandle> {
    await this.requireLegacyWriteRoute();
    const editId = skillEditId(input.requestId);
    const existing = await this.editStore.load(editId);
    if (existing !== null) {
      if (
        existing.requestId !== input.requestId ||
        existing.skillName !== input.skillName ||
        existing.metadata !== metadata ||
        existing.parentEditId !== parentEditId
      ) {
        throw new SkillVersionError('invalid_argument', 'requestId replayed with different edit inputs');
      }
      if (existing.workspaceId === null) {
        await this.openEditWorkspace(existing); // preparing 中断续作
      }
      return this.toHandle(existing);
    }

    const published = await this.legacyStore().readPublished();
    const basePathRevision = await this.legacyStore().pathRevision(published, input.skillName);
    const now = new Date().toISOString();
    const record: SkillEditRecord = {
      schema: 1,
      editId,
      requestId: input.requestId,
      skillName: input.skillName,
      repositoryDir: this.opts.repositoryDir,
      metadata,
      base: published as string,
      basePathRevision: basePathRevision as string | null,
      workspaceId: null,
      candidate: null,
      status: 'preparing',
      parentEditId,
      publishOperationId: null,
      version: null,
      current: null,
      createdAt: now,
      updatedAt: now,
    };
    await this.editStore.save(record); // 记录先于工作区：中断可重建
    await this.openEditWorkspace(record);
    if (parentEditId !== null) {
      this.opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_RETRIED,
        `dir=${this.opts.repositoryDir}`,
        `skill=${record.skillName}`,
        `editId=${record.editId}`,
        `parent=${parentEditId}`,
        `base=${record.base}`,
      );
    } else {
      this.opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_BEGAN,
        `dir=${this.opts.repositoryDir}`,
        `skill=${record.skillName}`,
        `editId=${record.editId}`,
        `base=${record.base}`,
      );
    }
    return this.toHandle(record);
  }

  async beginEdit(input: BeginEditInput): Promise<SkillEditHandle> {
    if (typeof input.requestId !== 'string' || input.requestId.length === 0) {
      throw new SkillVersionError('invalid_argument', 'requestId must be a non-empty string');
    }
    const metadata = validateBasis(input.basis);
    const skillName = validateSkillName(input.skillName);
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain') {
      if (await this.editStore.load(skillEditId(input.requestId)) !== null) {
        throw new SkillVersionError('invalid_argument', 'legacy edit requestId cannot be reused by a domain action');
      }
      return this.domainWriter().beginEdit({ ...input, skillName });
    }
    return this.beginEditInternal({ ...input, skillName }, metadata, null);
  }

  /**
   * 候选 SKILL.md 校验（候选字节权威：exportVersion 只读固定候选 commit，
   * 不判读可变工作区）。缺失/解析失败 typed 拒绝 + audit，候选保留。
   */
  private async validateCandidateSkill(record: SkillEditRecord): Promise<void> {
    const tmpRel = `${TMP_DIR}/validate-${record.editId}-${newUuid()}`;
    const tmpAbs = path.join(this.opts.stateDir, tmpRel);
    let content: string | null = null;
    let failReason: string | null = null;
    try {
      await this.legacyStore().exportVersion(record.candidate as VersionId, record.skillName, tmpAbs);
      content = await this.opts.fsFactory(tmpAbs).read('SKILL.md');
    } catch (e) {
      // 捕获为判定事实：下方统一 audit + typed 拒绝（候选保留），不吞咽
      failReason = `candidate for skill "${record.skillName}" has no readable SKILL.md: ${formatErr(e)}`;
    }
    await this.stateFs.removeDir(tmpRel).catch(() => undefined);

    if (failReason === null) {
      try {
        parseFrontmatterFrame(content as string, { eofTolerant: true });
      } catch (e) {
        // 同上：解析失败判定事实，下方统一 audit + typed 拒绝
        failReason = `candidate SKILL.md for skill "${record.skillName}" failed to parse: ${formatErr(e)}`;
      }
    }
    if (failReason !== null) {
      this.opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_VALIDATION_FAILED,
        `dir=${this.opts.repositoryDir}`,
        `skill=${record.skillName}`,
        `editId=${record.editId}`,
        `candidate=${record.candidate}`,
        `reason=${failReason}`,
      );
      throw new SkillVersionError('invalid_argument', `${failReason} (candidate ${record.candidate} retained)`);
    }
  }

  async submitEdit(editId: string): Promise<SubmitEditResult> {
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain') return this.domainWriter().submitEdit(editId);
    await this.requireLegacyWriteRoute();
    const record = await this.requireEdit(editId);
    // 终态重放：返回首次发布事实（重启后亦不重复发布）
    if (record.status === 'published') {
      return { kind: 'published', editId, version: record.version as string };
    }
    if (record.status === 'conflict') {
      return {
        kind: 'conflict',
        editId,
        base: record.base,
        current: record.current as string,
        candidate: record.candidate as string,
      };
    }
    if (record.status === 'cancelled') {
      throw new SkillVersionError('invalid_argument', `skill edit ${editId} is cancelled`);
    }
    if (record.workspaceId === null) {
      throw new SkillVersionError(
        'invalid_argument',
        `skill edit ${editId} has no workspace (begin did not complete); re-run beginEdit with the same requestId`,
      );
    }

    // 1. 保存候选（幂等：候选已持久绝不重新 save）
    if (record.candidate === null) {
      const candidate = await this.legacyStore().save({
        workspaceId: record.workspaceId,
        operationId: `edit-save-${record.editId}`,
        message: `edit ${record.skillName}\n\n${(JSON.parse(record.metadata) as SkillBasis).reason}`,
      });
      record.candidate = candidate as string;
      record.status = 'saved';
      record.updatedAt = new Date().toISOString();
      await this.editStore.save(record);
    }

    // 2. 候选校验（范围违规在发布侧 typed 拒绝；两处失败候选都保留）
    await this.validateCandidateSkill(record);

    // 3. 依据准入（Phase 1923 Step C）：未归因占位依据不得完成发布——typed
    // basis_required，候选与 saved 状态保留（不重建/不覆盖），补依据后重提。
    // 准入先于 publishOperationId 落盘：被拒尝试不占用发布幂等键。
    const basis = JSON.parse(record.metadata) as SkillBasis;
    if (!isPublishableBasis(basis)) {
      this.opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_BASIS_REQUIRED,
        `dir=${this.opts.repositoryDir}`,
        `skill=${record.skillName}`,
        `editId=${record.editId}`,
        `candidate=${record.candidate}`,
        `actor=${basis.actor}`,
      );
      return { kind: 'basis_required', editId: record.editId, candidate: record.candidate as string };
    }

    // 4. 条件发布（稳定 publishOperationId 先落盘：业务状态可经 VersionStore 记录重建）
    if (record.publishOperationId === null) {
      record.publishOperationId = `edit-publish-${record.editId}`;
      record.updatedAt = new Date().toISOString();
      await this.editStore.save(record);
    }
    let result: PublishResult;
    try {
      result = await this.legacyStore().publish({
        operationId: record.publishOperationId,
        candidate: record.candidate as VersionId,
        prefix: record.skillName,
        expectedPathRevision: record.basePathRevision as VersionId | null,
        metadata: record.metadata,
      });
    } catch (e) {
      if (e instanceof VersionStoreError && e.kind === 'candidate_out_of_scope') {
        const reason = `candidate for skill "${record.skillName}" modifies paths outside its subtree: ${e.message}`;
        this.opts.audit.write(
          SKILL_AUDIT_EVENTS.VERSION_EDIT_VALIDATION_FAILED,
          `dir=${this.opts.repositoryDir}`,
          `skill=${record.skillName}`,
          `editId=${record.editId}`,
          `candidate=${record.candidate}`,
          `reason=${reason}`,
        );
        throw new SkillVersionError('invalid_argument', `${reason} (candidate ${record.candidate} retained)`, { cause: e });
      }
      throw e;
    }
    return this.finalizeEdit(record, result);
  }

  /** 发布结果落定：事务记录迁移 + 技能清单/审计/投影推进；busy 保持 saved 待重试 */
  private async finalizeEdit(record: SkillEditRecord, result: PublishResult): Promise<SubmitEditResult> {
    if (result.kind === 'published') {
      await this.markEditPublished(record, result.version as string);
      return { kind: 'published', editId: record.editId, version: record.version as string };
    }
    if (result.kind === 'conflict') {
      await this.markEditConflict(record, result.current as string);
      return {
        kind: 'conflict',
        editId: record.editId,
        base: record.base,
        current: record.current as string,
        candidate: record.candidate as string,
      };
    }
    // busy：CAS 有界重试耗尽——持久呈现为待重试（saved + publishOperationId 在场，
    // 候选保留），绝不伪装成语义冲突；同 editId 重提续作
    return { kind: 'busy', editId: record.editId, operationId: result.operationId };
  }

  private async markEditPublished(record: SkillEditRecord, version: string): Promise<void> {
    record.status = 'published';
    record.version = version;
    record.updatedAt = new Date().toISOString();
    if (!this.state.skills.includes(record.skillName)) {
      this.state.skills.push(record.skillName);
      this.state.skills.sort();
    }
    await this.writeState();
    await this.editStore.save(record);
    this.opts.audit.write(
      SKILL_AUDIT_EVENTS.VERSION_EDIT_PUBLISHED,
      `dir=${this.opts.repositoryDir}`,
      `skill=${record.skillName}`,
      `editId=${record.editId}`,
      `version=${version}`,
    );
    await this.syncProjection();
  }

  private async markEditConflict(record: SkillEditRecord, current: string): Promise<void> {
    record.status = 'conflict';
    record.current = current;
    record.updatedAt = new Date().toISOString();
    await this.editStore.save(record);
    this.opts.audit.write(
      SKILL_AUDIT_EVENTS.VERSION_EDIT_CONFLICT,
      `dir=${this.opts.repositoryDir}`,
      `skill=${record.skillName}`,
      `editId=${record.editId}`,
      `current=${current}`,
      `candidate=${record.candidate}`,
    );
  }

  async retryEdit(input: RetryEditInput): Promise<SkillEditHandle> {
    if (typeof input.requestId !== 'string' || input.requestId.length === 0) {
      throw new SkillVersionError('invalid_argument', 'requestId must be a non-empty string');
    }
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain') return this.domainWriter().retryEdit(input);
    const old = await this.requireEdit(input.editId);
    if (old.status !== 'conflict') {
      throw new SkillVersionError(
        'invalid_argument',
        `only conflict edits can be retried: ${input.editId} (status=${old.status})`,
      );
    }
    // 从最新 published 新建分支并链接旧编辑；依据沿用旧记录原文。
    // 绝不 reset 原分支/自动 merge/强推旧候选字节——新工作区只含已发布内容。
    return this.beginEditInternal(
      { skillName: old.skillName, requestId: input.requestId, basis: JSON.parse(old.metadata) as SkillBasis },
      old.metadata,
      old.editId,
    );
  }

  /**
   * Phase 1923 Step C：原地补依据。只更新 saved（依据不可归因、发布未决）编辑的
   * 依据记录并派生新 publishOperationId——与旧失败尝试区分，避免 VersionStore 幂等键
   * 输入漂移（同 operationId 不同 metadata = 调用方契约错误）。候选内容不变、
   * 不重新捕获、不覆盖旧尝试；补依据不等于自动发布，随后经 submitEdit 从已保存
   * candidate 继续。同 requestId 重放返回首次补充事实（含已发布后的重放）。
   */
  async amendEditBasis(input: AmendEditBasisInput): Promise<SkillEditInfo> {
    await this.requireLegacyWriteRoute();
    if (typeof input.requestId !== 'string' || input.requestId.length === 0) {
      throw new SkillVersionError('invalid_argument', 'requestId must be a non-empty string');
    }
    const metadata = validateBasis(input.basis);
    if (!isPublishableBasis(input.basis)) {
      throw new SkillVersionError(
        'invalid_argument',
        'amended basis must be attributable (non-empty reason, attributed actor); placeholder identities are never a valid publish basis',
      );
    }
    const record = await this.requireEdit(input.editId);

    // 重放（先于状态门禁）：同 requestId 逐字校验后返回首次补充事实
    const prior = (record.amendments ?? []).find(a => a.requestId === input.requestId);
    if (prior !== undefined) {
      if (prior.metadata !== metadata) {
        throw new SkillVersionError('invalid_argument', 'basis amendment requestId replayed with different basis');
      }
      return this.toInfo(record);
    }
    if (record.status !== 'saved') {
      throw new SkillVersionError(
        'invalid_argument',
        `only saved edits blocked on basis can be amended: ${input.editId} (status=${record.status})`,
      );
    }
    if (isPublishableBasis(JSON.parse(record.metadata) as SkillBasis)) {
      // 依据已可发布（busy 待重试/并发窗口）：改依据会漂移既有发布幂等键输入，拒绝
      throw new SkillVersionError(
        'invalid_argument',
        `skill edit ${input.editId} already has an attributable basis; re-submit instead of amending`,
      );
    }

    const amendments = record.amendments ?? [];
    const publishOperationId = `edit-publish-${record.editId}-amend${amendments.length}`;
    record.metadata = metadata;
    record.publishOperationId = publishOperationId;
    record.amendments = [...amendments, {
      requestId: input.requestId,
      metadata,
      publishOperationId,
      at: new Date().toISOString(),
    }];
    record.updatedAt = new Date().toISOString();
    await this.editStore.save(record);
    this.opts.audit.write(
      SKILL_AUDIT_EVENTS.VERSION_EDIT_BASIS_AMENDED,
      `dir=${this.opts.repositoryDir}`,
      `skill=${record.skillName}`,
      `editId=${record.editId}`,
      `operationId=${publishOperationId}`,
    );
    return this.toInfo(record);
  }

  async cancelEdit(editId: string): Promise<SkillEditInfo> {
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain') return this.domainWriter().cancelEdit(editId);
    await this.requireLegacyWriteRoute();
    const record = await this.requireEdit(editId);
    if (record.status === 'published' || record.status === 'conflict') {
      throw new SkillVersionError('invalid_argument', `skill edit ${editId} already ${record.status}`);
    }
    if (record.status !== 'cancelled') {
      // 先保存可保存内容再登记；保存失败 loud 拒绝，工作区明确保留
      if (record.status === 'editing' && record.workspaceId !== null && record.candidate === null) {
        let candidate: VersionId;
        try {
          candidate = await this.legacyStore().save({
            workspaceId: record.workspaceId,
            operationId: `edit-save-${record.editId}`,
            message: `cancel edit ${record.skillName}`,
          });
        } catch (e) {
          throw new SkillVersionError(
            'store_error',
            `failed to save workspace before cancel; workspace retained at ${path.join(this.opts.workspaceParent, record.workspaceId)}: ${formatErr(e)}`,
          );
        }
        record.candidate = candidate as string;
      }
      record.status = 'cancelled';
      record.updatedAt = new Date().toISOString();
      await this.editStore.save(record);
      this.opts.audit.write(
        SKILL_AUDIT_EVENTS.VERSION_EDIT_CANCELLED,
        `dir=${this.opts.repositoryDir}`,
        `skill=${record.skillName}`,
        `editId=${record.editId}`,
        `candidate=${record.candidate}`,
      );
    }
    return this.toInfo(record);
  }

  /**
   * 对账：saved + publishOperationId（busy/崩溃窗口）经稳定幂等键查询 VersionStore
   * 操作记录，以发布权威结果重建业务状态（completed published/conflict → 迁移
   * 事务记录）；prepared/unknown 保持 saved 待重试，不误报。
   */
  private async reconcileEdit(record: SkillEditRecord): Promise<void> {
    if (record.status !== 'saved' || record.publishOperationId === null) return;
    const route = await this.versionRefs.poolRoute();
    // 域路由下旧 schema 只读归档；不得因对账把旧状态或旧回执重新写活。
    if (route.source === 'domain') return;
    const operationRoute: PoolReadRoute = route;
    const insp = await withRoutedStore(operationRoute, this.fixedDeps(), store =>
      store.inspectOperation(record.publishOperationId as string));
    if (insp.kind !== 'publish' || insp.status !== 'completed' || insp.result === undefined) return;
    if (insp.result.kind === 'published') {
      await this.markEditPublished(record, insp.result.version as string);
    } else if (insp.result.kind === 'conflict') {
      await this.markEditConflict(record, insp.result.current as string);
    }
  }

  async editStatus(editId: string): Promise<SkillEditInfo> {
    const route = await this.versionRefs.poolRoute();
    if (route.source === 'domain' && await this.domainWriter().loadEdit(editId) !== null) {
      return this.domainWriter().editStatus(editId);
    }
    const record = await this.requireEdit(editId);
    await this.reconcileEdit(record);
    return this.toInfo(record);
  }

  async editHistory(skillName?: string): Promise<readonly SkillEditInfo[]> {
    if (skillName !== undefined) validateSkillName(skillName);
    const route = await this.versionRefs.poolRoute();
    const domainInfos = route.source === 'domain' ? await this.domainWriter().editHistory(skillName) : [];
    const records = await this.editStore.list();
    const infos: SkillEditInfo[] = [...domainInfos];
    for (let i = records.length - 1; i >= 0; i--) {
      const record = records[i];
      if (skillName !== undefined && record.skillName !== skillName) continue;
      await this.reconcileEdit(record);
      infos.push(this.toInfo(record));
    }
    if (route.source === 'domain') {
      infos.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
        || b.editId.localeCompare(a.editId));
    }
    return infos;
  }

  // ========================================================================
  // Phase 1923 Step B：技能版本提交历史（VersionStore 发布事实 × 编辑事务对账）
  // ========================================================================

  /**
   * VersionStore publish metadata 原文 → SkillBasis（1920 起持久化的均为 basis JSON）。
   * 解析失败 = 记录损坏/非本服务依据格式：loud store_error，不静默降级为缺失。
   */
  private static parseBasisMetadata(metadata: string, operationId: string): SkillBasis {
    try {
      const basis = JSON.parse(metadata) as SkillBasis;
      validateBasis(basis); // 形状校验（非空 actor/reason、string[] sourceRefs）
      return basis;
    } catch (e) {
      // 持久化记录形状/JSON 损坏 = 存储事实损坏（store_error），不静默降级为缺失
      throw new SkillVersionError(
        'store_error',
        `publish metadata for operation ${operationId} is not a valid basis record: ${formatErr(e)}`,
      );
    }
  }

  /** 新→旧稳定排序：时间降序；同刻按 version/operationId/editId 字典序决胜（确定性） */
  private static compareHistoryEntries(a: SkillHistoryEntry, b: SkillHistoryEntry): number {
    const t = Date.parse(b.at) - Date.parse(a.at);
    if (t !== 0) return t;
    return (b.version ?? '').localeCompare(a.version ?? '')
      || (b.operationId ?? '').localeCompare(a.operationId ?? '')
      || (b.editId ?? '').localeCompare(a.editId ?? '');
  }

  async skillHistory(name: string): Promise<readonly SkillHistoryEntry[]> {
    validateSkillName(name);
    const entries: SkillHistoryEntry[] = [];
    const publishedOperationIds = new Set<string>();

    // 事实源 1：记录自己的 VersionStore 已发布历史（新→旧）+ 操作记录依据原文。
    // domain 历史项发行前必须已有精确版本绑定；legacy/archive 保留 raw VersionId。
    const route = await this.versionRefs.poolRoute();
    let storeRoute: PoolReadRoute = route;
    let prefix = name;
    let member: Awaited<ReturnType<SkillVersionRefStore['activeDomainMember']>> = null;
    const domainPoolId = route.poolId;
    if (route.source === 'domain') {
      if (domainPoolId === null) throw new SkillVersionError('store_error', 'domain route lacks poolId');
      member = await this.versionRefs.activeDomainMember(route, name);
      if (member === null) return entries;
      storeRoute = await this.versionRefs.domainStoreRoute(route, member);
      prefix = 'content';
    }
    await withRoutedStore(storeRoute, this.fixedDeps(), async store => {
      for (const h of await store.history(prefix)) {
        let basis: SkillBasis | null = null;
        if (h.operationId !== null) {
          publishedOperationIds.add(h.operationId);
          const insp = await store.inspectOperation(h.operationId);
          if ((insp.kind === 'publish' || insp.kind === 'root_publish') && insp.metadata !== null) {
            basis = SkillVersionService.parseBasisMetadata(insp.metadata, h.operationId);
          }
        }
        let version = h.version as string;
        if (member !== null) {
          version = await this.versionRefs.issueDomainToken({
            source: 'domain',
            version: h.version,
            prefix,
            repositoryDir: storeRoute.repositoryDir,
            poolId: domainPoolId as NonNullable<PoolReadRoute['poolId']>,
            skillId: member.skillId,
            domainId: member.domainId,
          }, name);
        }
        entries.push({
          version,
          at: h.committedAt,
          operationId: h.operationId,
          status: 'published',
          editId: null,
          basis,
        });
      }
    });

    // 事实源 2：编辑事务记录——已发布事务按 publishOperationId 对账并入（补 editId
    // 身份，不重复条目）；未发布事务（conflict/saved/cancelled/...）独立呈现。
    for (const record of await this.editHistory(name)) {
      if (
        record.status === 'published' &&
        record.publishOperationId !== null &&
        publishedOperationIds.has(record.publishOperationId)
      ) {
        const target = entries.find(e => e.operationId === record.publishOperationId);
        if (target !== undefined) {
          target.editId = record.editId;
          continue;
        }
      }
      entries.push({
        version: record.version,
        at: record.updatedAt,
        operationId: record.publishOperationId,
        status: record.status,
        editId: record.editId,
        basis: record.basis,
      });
    }

    entries.sort(SkillVersionService.compareHistoryEntries);
    return entries;
  }

  // ========================================================================
  // Phase 1919 Step F：安装来源版本固定——按已发布 commit 导出技能子树
  // ========================================================================

  /**
   * 安装 pinning 导出：commit 缺失/损坏/子树缺席 typed 失败（fail-closed，
   * 绝不回退 live 字节）；destination 独占性/库外约束由 VersionStore owner 强制。
   */
  async exportSkillVersion(input: ExportSkillVersionInput): Promise<void> {
    const name = validateSkillName(input.name);
    if (typeof input.version !== 'string' || input.version.length === 0) {
      throw new SkillVersionError('invalid_argument', 'version must be a non-empty string');
    }
    if (!path.isAbsolute(input.destination)) {
      throw new SkillVersionError('invalid_argument', `destination must be an absolute path: ${input.destination}`);
    }
    try {
      const selection = await this.versionRefs.resolve(name, input.version);
      await exportFixedSkillVersion(selection, input.destination, this.fixedDeps());
    } catch (error) {
      if (error instanceof SkillVersionError || error instanceof VersionStoreError) {
        throw fixedReadError(`export skill "${name}" at version ${input.version} failed`, error);
      }
      throw error;
    }
  }
}

/** Phase 1919 Step B：构造并完成迁移/投影同步的服务工厂（失败 loud，不降级为 live 读取）。 */
export async function createSkillVersions(opts: SkillVersionsOptions): Promise<SkillVersions> {
  return SkillVersionService.create(opts);
}

/** 仅供测试：注入 VersionStore 端口。生产装配使用 createSkillVersions。 */
export async function createSkillVersionsInternal(
  opts: SkillVersionsOptions,
  internals: { versionStore?: VersionStoreAccess },
): Promise<SkillVersions> {
  return SkillVersionService.create(opts, internals);
}
