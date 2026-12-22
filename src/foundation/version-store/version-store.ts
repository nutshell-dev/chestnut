/**
 * VersionStore - 通用目录版本库（Phase 1918 Step B）
 *
 * 与 Snapshot（自动快照、30s 节流、失败后清理 .git）正交的独立能力：
 * - 版本库位于调用者指定目录的 `.git`（独立 Git 根，绝不向上发现 agent repo 冒充成功）
 * - 分支工作区由本模块在调用者允许的 workspace parent 创建（git worktree --detach +
 *   独立分支 ref + 每工作区独立 index），Git 元数据由本模块唯一访问
 * - begin/save 以 operationId 幂等：重试返回相同持久结果，不以节流返回假成功
 * - 只读观察不写库；创建/旧库接纳/续建持 O_EXCL 锁，ready 快开不取锁
 * - init/并发 init 不清理任何 `.git`，失败保留现场
 *
 * 磁盘事实布局（fs.baseDir 必须等于已解析的 repositoryDir）：
 *   <ownerRoot>/version-store/<libraryId>/repository/.git  版本库（HEAD → refs/version/published）
 *   <ownerRoot>/version-store/<libraryId>/workspaces/      分支工作区
 *   <repositoryDir>/.git/version-store/      旧 format1 JSON 迁移证据与私有 index
 *   refs/version/operations/<sha256(opId)>    format2 操作日志（record.json 提交链）
 *   refs/version/published                   已发布 ref（Step C 唯一提交点）
 *   refs/version/workspaces/<wsId>           候选分支（失败候选保留可达，不靠 reflog）
 *   refs/version/attempts/                   旧 save/publish 候选留存 ref（迁移兼容）
 *   refs/version/candidates/<opHash>/<phase> 新内容候选 create-only 留存 ref
 */

import * as path from 'path';
import { newUuid, sha256Hex, sha256ShortHex } from '../node-utils/index.js';
import { exec as defaultExec, type ProcessExecError } from '../process-exec/index.js';
import type { FileSystem } from '../fs/index.js';
import type { AuditLog } from '../audit/index.js';
import {
  emitVersionStoreExported,
  emitVersionStoreExportFailed,
  emitVersionStorePublishBusy,
  emitVersionStorePublishConflict,
  emitVersionStorePublished,
  emitVersionStorePublishFailed,
  emitVersionStoreSaved,
  emitVersionStoreSaveFailed,
  emitVersionStoreWorkspaceBegan,
  emitVersionStoreAuditChecked,
} from './audit-emit.js';
import { preserveGitDiagnostic, type GitDiagnosticPolicy } from './git-diagnostics.js';
import { VERSION_GIT_IDENTITY, VERSION_GIT_SYNC_ARGS } from './git-execution-policy.js';
import {
  VersionStoreError,
  type ArchiveOptions,
  type CommitFact,
  type EditWorkspace,
  type OperationId,
  type OperationInspection,
  type PublishInput,
  type RootPublishInput,
  type PublishResult,
  type VersionHistoryEntry,
  type VersionId,
  type VersionStore,
  type VersionStoreArchive,
  type VersionStoreErrorKind,
  type VersionFailureContext,
  type VersionStoreOptions,
  type ResolvedVersionStoreOptions,
} from './version-types.js';
import { resolveLibrary } from './library-layout.js';
import { observeGitVersionRepositoryForArchive, openGitVersionRepository } from './repository.js';
import { GitOperationJournal, operationRef } from './operation-journal.js';
import { scanLegacyOperationRecords } from './legacy-records.js';
import { guardedRefTransaction, isExactRefLock } from './git-ref-transaction.js';
import {
  OPERATION_RECORD_MAX_ATTEMPTS,
  type GuardedReplaceResult,
  type OperationHead,
  type OperationInput,
  type OperationRecord,
  type PublishRecord,
  type RootPublishRecord,
  type PublishRecordResult,
  type RefGuard,
  saveRecordStage,
  type SaveRecord,
  type WorkspaceRecord,
} from './operation-records.js';

// Node.js child_process / exec 抛错时未声明的 dynamic property（同 snapshot.ts 形态）
type NodeExecError = Error & Partial<ProcessExecError> & { stdout?: string };

const PUBLISHED_REF = 'refs/version/published';
const WORKSPACE_REF_PREFIX = 'refs/version/workspaces/';
const SAVE_ATTEMPT_REF_PREFIX = 'refs/version/attempts/save-';
const CANDIDATE_REF_PREFIX = 'refs/version/candidates/';
const STATE_DIR = '.git/version-store';
const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA1_RE = /^[0-9a-f]{40}$/;
/** save message 上限（argv 安全 + commit 对象尺寸护栏）；不透明内容原样写入 */
const MAX_MESSAGE_CHARS = 32_000;
/** publish metadata 上限：caller 原样提供的不透明内容，只校验大小/编码 */
const MAX_METADATA_CHARS = 16_000;
/** publish CAS 有界重试上限（耗尽返回 busy，不伪造语义冲突） */
const PUBLISH_MAX_ATTEMPTS = 3;

interface GitFailure {
  ok: false;
  exitCode: number;
  output: string;
  stdout?: string;
  stderr?: string;
  cause: unknown;
}

type GitResult =
  | { ok: true; stdout: string; stderr: string }
  | GitFailure;

interface ArchiveState {
  storageFormat: 1 | 2 | 3;
  scratchDir: string;
  scratchFs: FileSystem;
  originalRepositoryDir?: string;
  operations: ReadonlyMap<string, OperationRecord>;
  assertExportDestination: (destination: string) => Promise<void>;
}

type SaveProgress =
  | { kind: 'done'; version: VersionId }
  | { kind: 'advanced'; head: OperationHead };

type GitOptions = {
  cwd?: string;
  gitDir?: string;
  discovery?: boolean;
  indexFile?: string;
  stdin?: string;
  raw?: boolean;
  /** 失败/诊断调用的逐点事实，不做统一默认值。 */
  failure: VersionFailureContext;
  /** 成功命令本身已确认提交时，成功 stderr 审计失败也必须携带该事实。 */
  successCommit?: CommitFact;
  /** 查询与动作逐调用选择诊断政策，不共享实例级模式。 */
  diagnostics?: GitDiagnosticPolicy;
};

function notApplied(): CommitFact {
  return { kind: 'not_applied' };
}

function unknownCommit(): CommitFact {
  return { kind: 'unknown' };
}

function applied(version: string): CommitFact {
  return { kind: 'applied', version: asVersionId(version) };
}

function failureContext(
  stage: string,
  commit: CommitFact,
  operationId?: string,
  evidence: readonly string[] = [],
): VersionFailureContext {
  return { stage, operationId, evidence, commit };
}

function processEvidence(error: NodeExecError): string[] {
  return [
    `exitCode=${String(error.exitCode)}`,
    `signal=${String(error.signal)}`,
    `killed=${String(error.killed)}`,
    `termination=${error.termination === undefined ? 'undefined' : JSON.stringify(error.termination)}`,
    `stdout=${error.stdout === undefined ? '<unavailable>' : error.stdout}`,
    `stderr=${error.stderr === undefined ? '<unavailable>' : error.stderr}`,
    `output=${error.output ?? '<unavailable>'}`,
  ];
}

function gitFailureEvidence(error: GitFailure): string[] {
  return [
    `exitCode=${error.exitCode}`,
    `stdout=${error.stdout === undefined ? '<unavailable>' : error.stdout}`,
    `stderr=${error.stderr === undefined ? '<unavailable>' : error.stderr}`,
    `output=${error.output}`,
  ];
}

function withEvidence(context: VersionFailureContext, evidence: readonly string[]): VersionFailureContext {
  return { ...context, evidence: [...context.evidence, ...evidence] };
}

function gitBackendFailure(message: string, result: GitFailure, context: VersionFailureContext): VersionStoreError {
  return new VersionStoreError('backend_failure', message, {
    cause: result.cause,
    context: withEvidence(context, gitFailureEvidence(result)),
  });
}

function structuredFailure(
  kind: VersionStoreErrorKind,
  message: string,
  context: VersionFailureContext,
  cause?: unknown,
): VersionStoreError {
  return new VersionStoreError(kind, message, { cause, context });
}

function asVersionId(sha: string): VersionId {
  return sha as VersionId;
}

function validateOperationId(operationId: string): void {
  if (typeof operationId !== 'string' || operationId.length === 0 || operationId.includes('\0')) {
    throw structuredFailure(
      'invalid_argument',
      'operationId must be a non-empty string',
      failureContext('validate', notApplied()),
    );
  }
}

/**
 * prefix 校验：字面相对子目录路径（模块不解释业务名）。拒绝绝对/越界/规范化
 * 段与 git pathspec / rev:path 语法元字符，保证 `-- <prefix>` 与 `<rev>:<prefix>`
 * 两处字面语义安全。
 */
function validatePrefix(prefix: string): string {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw structuredFailure(
      'invalid_argument',
      'prefix must be a non-empty relative subdirectory path',
      failureContext('validate', notApplied()),
    );
  }
  if (/[\0\\:*?[\]]/.test(prefix)) {
    throw structuredFailure(
      'invalid_argument',
      `prefix contains forbidden character: ${prefix}`,
      failureContext('validate', notApplied()),
    );
  }
  if (prefix.startsWith('/') || prefix.endsWith('/')) {
    throw structuredFailure(
      'invalid_argument',
      `prefix must not start/end with '/': ${prefix}`,
      failureContext('validate', notApplied()),
    );
  }
  for (const seg of prefix.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw structuredFailure(
        'invalid_argument',
        `prefix has invalid segment: ${prefix}`,
        failureContext('validate', notApplied()),
      );
    }
  }
  return prefix;
}

class GitVersionStore implements VersionStore {
  private readonly repositoryDir: string;
  private readonly workspaceParent: string;
  private readonly fs: FileSystem;
  private readonly audit: AuditLog;
  private readonly openMode: ResolvedVersionStoreOptions['openMode'];
  private readonly execImpl: typeof defaultExec;
  /** fs.realpath('.git') 解析出的物理 git dir；open() 归属验证后设置 */
  private realGitDir = '';
  private journal!: GitOperationJournal;
  private archive?: ArchiveState;

  constructor(options: ResolvedVersionStoreOptions, execute: typeof defaultExec) {
    this.repositoryDir = options.repositoryDir;
    this.workspaceParent = options.workspaceParent;
    this.fs = options.fs;
    this.audit = options.audit;
    this.openMode = options.openMode;
    this.execImpl = execute;
  }

  private async failAudited(
    error: VersionStoreError,
    event: string,
    detail: unknown,
    write: () => void,
  ): Promise<never> {
    await emitVersionStoreAuditChecked(this.diagnosticFs(), { event, detail }, error.context, write, error);
    throw error;
  }

  // ========================================================================
  // git 执行（argv 调用，绝不拼 shell；env 白名单 GIT_CONFIG_NOSYSTEM 防全局配置干扰）
  // ========================================================================

  /**
   * @param discovery true 时不显式传 --git-dir（init/归属验证/worktree 探测专用，
   *                  调用前必须已确认目标目录自身持有 .git，不会向上发现外来 repo）
   * @param raw true 时 stdout 不 trim（blob 等字节内容读取专用）
   */
  private diagnosticFs(): FileSystem {
    return this.archive?.scratchFs ?? this.fs;
  }

  private ownedDiagnostics(): GitDiagnosticPolicy {
    return { kind: 'owned', fs: this.diagnosticFs(), audit: this.audit };
  }

  private async gitExec(args: string[], opts: GitOptions): Promise<GitResult> {
    const policy = opts.diagnostics ?? this.ownedDiagnostics();
    const env: Record<string, string> = {
      GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C',
      ...VERSION_GIT_IDENTITY,
    };
    if (opts.indexFile !== undefined) env.GIT_INDEX_FILE = opts.indexFile;
    let fullArgs = args;
    if (opts.gitDir !== undefined) {
      fullArgs = ['--git-dir', opts.gitDir, ...args];
    } else if (!opts.discovery && this.realGitDir) {
      fullArgs = ['--git-dir', this.realGitDir, ...args];
    }
    try {
      const r = await this.execImpl('git', [...VERSION_GIT_SYNC_ARGS, ...fullArgs], {
        cwd: opts.cwd ?? this.repositoryDir,
        env,
        stdin: opts.stdin,
      });
      // 成功数据仅取纯 stdout；stderr 原文独立观察，审计失败也不伪装提交事实。
      await preserveGitDiagnostic(policy, this.repositoryDir, r.stderr, {
        ...opts.failure,
        commit: opts.successCommit ?? opts.failure.commit,
      });
      return { ok: true, stdout: opts.raw ? r.stdout : r.stdout.trim(), stderr: r.stderr?.trim() ?? '' };
    } catch (e) {
      if (e instanceof VersionStoreError) throw e;
      const ne = e as NodeExecError;
      const hasSignal = typeof ne.signal === 'string' && ne.signal.length > 0;
      const executionUnknown = hasSignal || ne.killed === true || ne.maxBufferExceeded === true ||
        ne.termination !== undefined;
      // signal/timeout/spawn 必须先于普通 exitCode 判定；signal+exitCode 不是 CAS 竞争。
      if (executionUnknown || typeof ne.exitCode !== 'number') {
        throw structuredFailure(
          'backend_failure',
          `git ${args[0]} execution outcome unknown: ${ne.message.slice(0, 300)}`,
          withEvidence(opts.failure, processEvidence(ne)),
          e,
        );
      }
      const failure: GitFailure = {
        ok: false,
        exitCode: ne.exitCode,
        output: ne.output ?? ne.message,
        stdout: ne.stdout,
        stderr: ne.stderr,
        cause: e,
      };
      await preserveGitDiagnostic(
        policy, this.repositoryDir, failure.stderr, opts.failure, failure.cause,
      );
      return failure;
    }
  }

  private async git(args: string[], opts: GitOptions): Promise<{ stdout: string; stderr: string }> {
    const r = await this.gitExec(args, opts);
    if (!r.ok) {
      throw gitBackendFailure(
        `git ${args[0]} failed (exit ${r.exitCode}): ${r.output.slice(0, 300)}`,
        r,
        opts.failure,
      );
    }
    return { stdout: r.stdout, stderr: r.stderr };
  }

  // ========================================================================
  // open：中立只读观察 + existing/create-if-absent 明确生命周期
  // ========================================================================

  async open(): Promise<void> {
    if (!path.isAbsolute(this.workspaceParent)) {
      throw structuredFailure(
        'invalid_argument',
        `workspaceParent must be absolute: ${this.workspaceParent}`,
        failureContext('validate', notApplied()),
      );
    }
    const opened = await openGitVersionRepository({
      repositoryDir: this.repositoryDir,
      workspaceParent: this.workspaceParent,
      fs: this.fs,
      audit: this.audit,
      openMode: this.openMode,
    }, this.execImpl);
    this.realGitDir = opened.realGitDir;
    this.journal = new GitOperationJournal({
      repositoryDir: this.repositoryDir,
      realGitDir: this.realGitDir,
      fs: this.fs,
      audit: this.audit,
      execute: this.execImpl,
    });
  }

  /** Private archive initialization: observation/admission only, never the writable open/upgrade path. */
  async openArchive(
    options: ArchiveOptions,
    opened: { realGitDir: string; storageFormat: 1 | 2 | 3 },
    scratchFs: FileSystem,
    assertExportDestination: (destination: string) => Promise<void>,
  ): Promise<void> {
    const repositoryRoot = path.dirname(opened.realGitDir);
    const relativeScratch = path.relative(repositoryRoot, options.scratchDir);
    if (relativeScratch === '' || (relativeScratch !== '..' &&
      !relativeScratch.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeScratch))) {
      throw structuredFailure(
        'invalid_argument',
        'scratchDir must resolve outside the repository directory',
        failureContext('validate', notApplied()),
      );
    }
    this.realGitDir = opened.realGitDir;
    this.archive = {
      storageFormat: opened.storageFormat,
      scratchDir: options.scratchDir,
      scratchFs,
      originalRepositoryDir: options.originalRepositoryDir,
      operations: new Map(),
      assertExportDestination,
    };
    this.journal = new GitOperationJournal({
      repositoryDir: this.repositoryDir,
      realGitDir: this.realGitDir,
      fs: this.fs,
      audit: this.audit,
      execute: this.execImpl,
    });
    const operations = new Map<string, OperationRecord>();
    if (opened.storageFormat === 1) {
      const legacy = await scanLegacyOperationRecords({
        repositoryDir: this.repositoryDir,
        realGitDir: this.realGitDir,
        originalRepositoryDir: options.originalRepositoryDir,
        fs: this.fs,
        execute: this.execImpl,
        diagnostics: this.ownedDiagnostics(),
      });
      if (legacy.evidence.length > 0) {
        throw structuredFailure(
          'record_corrupt', 'legacy archive operation records are invalid or collide',
          failureContext('observe', unknownCommit(), undefined, legacy.evidence),
        );
      }
      for (const record of legacy.records) operations.set(record.operationId, record);
    } else if (opened.storageFormat === 2) {
      for (const head of await this.journal.readAllForArchive()) {
        if (operations.has(head.record.operationId)) {
          throw structuredFailure(
            'record_corrupt', 'archive operation id collision',
            failureContext('observe', unknownCommit(), head.record.operationId),
          );
        }
        operations.set(head.record.operationId, head.record);
      }
    }
    this.archive.operations = operations;
  }

  // ========================================================================
  // 版本 / 工作区校验
  // ========================================================================

  /** Only commits reachable from content refs are public VersionIds; operation logs never qualify. */
  private async requireCommit(sha: string, what: string, context: VersionFailureContext): Promise<VersionId> {
    if (typeof sha !== 'string' || !SHA1_RE.test(sha)) {
      throw structuredFailure('invalid_argument', `${what} must be a 40-hex sha1: ${String(sha)}`, context);
    }
    const type = await this.gitExec(['cat-file', '-t', sha], { failure: context });
    if (!type.ok || type.stdout !== 'commit') {
      throw structuredFailure(
        'unknown_version', `${what} does not resolve to a commit: ${sha}`, context,
        type.ok ? undefined : type.cause,
      );
    }
    const refs = await this.gitExec([
      'for-each-ref', '--count=1', '--format=%(refname) %(objectname)', '--contains', sha,
      PUBLISHED_REF, WORKSPACE_REF_PREFIX, 'refs/version/attempts/', CANDIDATE_REF_PREFIX,
    ], { failure: context });
    if (!refs.ok) throw gitBackendFailure('failed to enumerate content version refs', refs, context);
    const lines = refs.stdout.split('\n').filter(Boolean);
    if (lines.length > 0) {
      const match = lines[0].match(/^(refs\/version\/(?:published|workspaces\/|attempts\/|candidates\/).*) ([0-9a-f]{40})$/);
      if (match === null) {
        throw structuredFailure('observation_failed', 'malformed content ref listing', withEvidence(context, [lines[0]]));
      }
      return asVersionId(sha);
    }
    throw structuredFailure(
      'unknown_version', `${what} is not reachable from a content version ref: ${sha}`,
      withEvidence(context, ['operation journal refs are explicitly excluded']),
    );
  }

  private worktreesPrefix(): string {
    return this.realGitDir + path.sep + 'worktrees' + path.sep;
  }

  private mapArchiveAliasPath(value: string): string {
    const original = this.archive?.originalRepositoryDir;
    if (original === undefined || !path.isAbsolute(value) || path.normalize(value) !== value) return value;
    const relative = path.relative(original, value);
    if (relative === '') return this.repositoryDir;
    if (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      return path.join(this.repositoryDir, relative);
    }
    return value;
  }

  private archiveWorkspaceRecord(record: WorkspaceRecord, context: VersionFailureContext): WorkspaceRecord {
    const original = this.archive?.originalRepositoryDir;
    if (original === undefined) return record;
    const originalAdmin = path.join(original, '.git', 'worktrees');
    const currentAdmin = path.join(this.realGitDir, 'worktrees');
    const expectedParents = this.archive?.storageFormat === 1
      ? [originalAdmin, currentAdmin]
      : [originalAdmin];
    if (!path.isAbsolute(record.gitDir) || path.normalize(record.gitDir) !== record.gitDir ||
      !expectedParents.includes(path.dirname(record.gitDir))) {
      throw structuredFailure(
        'record_corrupt', 'workspace record does not match the declared original repository alias',
        withEvidence(context, [
          `originalRepositoryDir=${original}`, `gitDir=${record.gitDir}`, `expectedParent=${originalAdmin}`,
        ]),
      );
    }
    return {
      ...record,
      path: this.mapArchiveAliasPath(record.path),
      gitDir: path.join(this.realGitDir, 'worktrees', path.basename(record.gitDir)),
    };
  }

  private async assertWorkspaceRecord(
    input: WorkspaceRecord, workspaceId: string, context: VersionFailureContext, action: boolean,
  ): Promise<WorkspaceRecord> {
    const record = this.archiveWorkspaceRecord(input, context);
    const adminRoot = path.join(this.realGitDir, 'worktrees');
    if (record.workspaceId !== workspaceId ||
      record.workspaceId !== `ws-${sha256ShortHex(`begin:${record.operationId}`, 24)}` ||
      record.branch !== WORKSPACE_REF_PREFIX + workspaceId ||
      !path.isAbsolute(record.gitDir) || path.dirname(record.gitDir) !== adminRoot ||
      path.normalize(record.gitDir) !== record.gitDir) {
      throw structuredFailure('record_corrupt', `workspace record invalid: ${workspaceId}`,
        withEvidence(context, [`workspaceId=${workspaceId}`, `gitDir=${record.gitDir}`]));
    }
    const admin = path.join('.git', 'worktrees', path.basename(record.gitDir));
    let physicalAdmin: string;
    let backlink: string;
    try {
      physicalAdmin = await this.fs.realpath(admin);
      backlink = await this.fs.read(path.join(admin, 'gitdir'));
    } catch (cause) {
      throw structuredFailure('observation_failed', 'cannot observe workspace registration',
        withEvidence(context, [`workspaceId=${workspaceId}`, `admin=${admin}`]), cause);
    }
    // Git terminates this path with one LF; trim() would destroy valid path bytes.
    const gitFile = backlink.endsWith('\n') ? backlink.slice(0, -1) : backlink;
    const mappedGitFile = this.mapArchiveAliasPath(gitFile);
    if (physicalAdmin !== record.gitDir || !path.isAbsolute(gitFile) ||
      path.basename(gitFile) !== '.git' || path.normalize(gitFile) !== gitFile ||
      path.basename(path.dirname(gitFile)) !== workspaceId) {
      throw structuredFailure('record_corrupt', 'invalid workspace registration backlink',
        withEvidence(context, [`workspaceId=${workspaceId}`, `gitDir=${record.gitDir}`, `backlink=${backlink}`]));
    }
    // One query proves the actual admin/common dir, physical root, root-relative
    // prefix and detached creation base. Compare the whole frame: paths may contain LF.
    const aliased = this.archive?.originalRepositoryDir !== undefined;
    const observation = await this.git(aliased ? [
      '--git-dir', record.gitDir, '--work-tree', path.dirname(mappedGitFile),
      'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel', '--show-prefix',
      '--verify', 'HEAD^{commit}',
    ] : [
      '-C', record.path, 'rev-parse', '--path-format=absolute', '--git-dir',
      '--git-common-dir', '--show-toplevel', '--show-prefix', '--verify', 'HEAD^{commit}',
    ], {
      discovery: true, raw: true, failure: context,
      diagnostics: action ? this.ownedDiagnostics() : { kind: 'readonly' },
    });
    const expected = aliased
      ? `${this.realGitDir}\n${path.dirname(mappedGitFile)}\n\n${record.base}\n`
      : `${record.gitDir}\n${this.realGitDir}\n${path.dirname(mappedGitFile)}\n\n${record.base}\n`;
    if (observation.stdout !== expected) {
      throw structuredFailure('record_corrupt', 'workspace record disagrees with registered worktree',
        withEvidence(context, [`workspaceId=${workspaceId}`, `expected=${expected}`, `observed=${observation.stdout}`]));
    }
    return record;
  }

  private async loadWorkspaceRecord(
    workspaceId: string, context: VersionFailureContext, action: boolean,
  ): Promise<WorkspaceRecord> {
    let record: WorkspaceRecord | null;
    if (!action && this.archive !== undefined && this.archive.storageFormat !== 3) {
      const matches = [...this.archive.operations.values()].flatMap(candidate =>
        candidate.kind === 'begin' && candidate.state === 'ready' && candidate.data.workspaceId === workspaceId
          ? [candidate.data] : []);
      if (matches.length > 1) {
        throw structuredFailure(
          'record_corrupt', 'multiple archive creation records name the same workspace',
          withEvidence(context, [`workspaceId=${workspaceId}`]),
        );
      }
      record = matches[0] ?? null;
    } else {
      record = action
        ? await this.journal.findWorkspaceForAction(workspaceId)
        : await this.journal.findWorkspace(workspaceId);
    }
    if (record === null) throw structuredFailure('unknown_workspace', `unknown workspace: ${workspaceId}`, context);
    return this.assertWorkspaceRecord(record, workspaceId, context, action);
  }

  /**
   * 探测 wsPath 是否已注册为本库 worktree；返回其 admin git-dir（含归属校验）或 null。
   * git -C 处理目录缺失（exit 128 → null），不会向上发现外来 repo 冒充成功
   * （containment 校验拒绝 realGitDir/worktrees/ 之外的一切解析结果）。
   */
  private async probeWorktreeGitDir(wsPath: string): Promise<string | null> {
    const r = await this.gitExec(
      ['-C', wsPath, 'rev-parse', '--path-format=absolute', '--git-dir'],
      { discovery: true, failure: failureContext('begin', notApplied()) },
    );
    if (!r.ok) return null;
    if (!r.stdout.startsWith(this.worktreesPrefix())) return null;
    return r.stdout;
  }

  private async probeWorktreeGitDirAndHead(
    wsPath: string,
    failure: VersionFailureContext,
  ): Promise<{ gitDir: string; head: string } | null> {
    const r = await this.gitExec(
      ['-C', wsPath, 'rev-parse', '--path-format=absolute', '--git-dir', '--verify', 'HEAD^{commit}'],
      { discovery: true, raw: true, failure },
    );
    if (!r.ok || !r.stdout.endsWith('\n')) return null;
    const lines = r.stdout.slice(0, -1).split('\n');
    if (lines.length !== 2) return null;
    const [gitDir, head] = lines;
    if (!gitDir.startsWith(this.worktreesPrefix()) || !SHA1_RE.test(head)) return null;
    return { gitDir, head };
  }

  // ========================================================================
  // begin：开启（或幂等重开）分支工作区
  // ========================================================================

  private async readyBeginResult(record: WorkspaceRecord): Promise<EditWorkspace> {
    const context = failureContext('observe', notApplied(), record.operationId);
    await this.assertWorkspaceRecord(record, record.workspaceId, context, true);
    const tip = await this.gitExec(['rev-parse', '--verify', '--quiet', `${record.branch}^{commit}`], {
      failure: context,
    });
    if (!tip.ok) {
      throw structuredFailure('record_corrupt', `workspace branch missing: ${record.branch}`,
        withEvidence(context, gitFailureEvidence(tip)), tip.cause);
    }
    return { id: record.workspaceId, base: asVersionId(record.base), path: record.path };
  }

  async begin(input: { operationId: OperationId; base: VersionId }): Promise<EditWorkspace> {
    validateOperationId(input.operationId);
    const base = await this.requireCommit(input.base, 'base', failureContext('validate', notApplied(), input.operationId));
    const workspaceId = `ws-${sha256ShortHex(`begin:${input.operationId}`, 24)}`;
    const proposedPath = path.join(this.workspaceParent, workspaceId);
    const operationInput: OperationInput = { kind: 'begin', operationId: input.operationId, base };
    const planned: OperationRecord = {
      schema: 2, kind: 'begin', operationId: input.operationId, input: operationInput,
      state: 'planned', workspaceId, path: proposedPath,
    };
    // Claim is the first mutation. A different kind/input loser creates no branch or worktree.
    let head = await this.journal.claim(operationInput, planned);
    if (head.record.kind !== 'begin') throw new Error('journal kind invariant');
    if (head.record.state === 'ready') return this.readyBeginResult(head.record.data);
    const wsPath = head.record.path;

    const branch = WORKSPACE_REF_PREFIX + workspaceId;
    const tipProbe = await this.gitExec(['rev-parse', '--verify', '--quiet', `${branch}^{commit}`], {
      failure: failureContext('begin', notApplied(), input.operationId),
    });
    if (tipProbe.ok && tipProbe.stdout !== base) {
      throw structuredFailure('record_corrupt', 'planned workspace branch does not match its begin base',
        failureContext('observe', notApplied(), input.operationId,
          [`branch=${branch}`, `base=${base}`, `tip=${tipProbe.stdout}`]));
    }
    if (!tipProbe.ok) {
      const cas = await this.gitExec(['update-ref', branch, base, ZERO_SHA], {
        failure: failureContext('begin', notApplied(), input.operationId),
      });
      if (!cas.ok) {
        const adopted = await this.git(['rev-parse', '--verify', `${branch}^{commit}`], {
          failure: failureContext('observe', unknownCommit(), input.operationId),
        });
        if (adopted.stdout !== base) {
          throw structuredFailure('record_corrupt', 'concurrent workspace branch has a different base',
            failureContext('observe', notApplied(), input.operationId,
              [`branch=${branch}`, `base=${base}`, `tip=${adopted.stdout}`]));
        }
      }
    }

    const beginFailure = failureContext('begin', notApplied(), input.operationId);
    const observeFailure = failureContext('observe', notApplied(), input.operationId);
    let worktree = await this.probeWorktreeGitDirAndHead(wsPath, beginFailure);
    if (worktree === null) {
      const add = await this.gitExec(['worktree', 'add', '--detach', wsPath, base], {
        failure: beginFailure,
      });
      worktree = await this.probeWorktreeGitDirAndHead(wsPath, observeFailure);
      if (!add.ok && worktree === null) {
        const gitDir = await this.probeWorktreeGitDir(wsPath);
        if (gitDir === null) {
          throw gitBackendFailure(`git worktree add failed: ${add.output.slice(0, 300)}`, add, beginFailure);
        }
        throw structuredFailure('observation_failed', 'registered worktree does not match the planned begin base',
          withEvidence(observeFailure, [`workspacePath=${wsPath}`, `base=${base}`, 'head=<unreadable>']));
      }
    }
    if (worktree === null) {
      throw structuredFailure('observation_failed', `worktree registration probe failed: ${wsPath}`,
        withEvidence(observeFailure, [`workspacePath=${wsPath}`]));
    }
    const { gitDir, head: worktreeHead } = worktree;
    if (worktreeHead !== base) {
      throw structuredFailure('observation_failed', 'registered worktree does not match the planned begin base',
        withEvidence(observeFailure, [`workspacePath=${wsPath}`, `base=${base}`, `head=${worktreeHead}`]));
    }

    for (let attempt = 0; attempt < OPERATION_RECORD_MAX_ATTEMPTS; attempt++) {
      if (head.record.kind !== 'begin') throw new Error('journal kind invariant');
      if (head.record.state === 'ready') return this.readyBeginResult(head.record.data);
      const data: WorkspaceRecord = {
        schema: 1, kind: 'workspace', workspaceId, operationId: input.operationId,
        base, branch, path: head.record.path, gitDir,
      };
      const next: OperationRecord = {
        schema: 2, kind: 'begin', operationId: input.operationId, input: operationInput, state: 'ready', data,
      };
      const result = await this.journal.replace(head, next);
      head = result.head;
      if (result.kind === 'advanced') continue;
      const ready = head.record.kind === 'begin' && head.record.state === 'ready' ? head.record.data : data;
      await emitVersionStoreAuditChecked(this.fs, {
        event: 'snapshot_version_workspace_began',
        detail: { dir: this.repositoryDir, workspace: workspaceId, base, branch, operationId: input.operationId },
      }, failureContext('begin', notApplied(), input.operationId), () => emitVersionStoreWorkspaceBegan(this.audit, {
        dir: this.repositoryDir, workspace: workspaceId, base, branch, operationId: input.operationId,
      }));
      return this.readyBeginResult(ready);
    }
    throw structuredFailure('backend_failure', 'begin operation record advanced too many times',
      failureContext('begin', notApplied(), input.operationId, [`workspaceId=${workspaceId}`]));
  }

  // ========================================================================
  // save：无节流持久保存完整候选内容（独立 index + commit-tree + 分支 CAS）
  // ========================================================================

  private saveData(head: OperationHead): SaveRecord {
    if (head.record.kind !== 'save') throw new Error('journal kind invariant');
    return head.record.data;
  }

  private async replaceSave(
    head: OperationHead,
    data: SaveRecord,
    message: string,
    fact?: { stage: string; commit: CommitFact },
  ): Promise<{ kind: 'written' | 'advanced'; head: OperationHead }> {
    if (head.record.kind !== 'save') throw new Error('journal kind invariant');
    const input = head.record.input.message === null
      ? { ...head.record.input, message, messageSha256: sha256Hex(message) }
      : head.record.input;
    try {
      return await this.journal.replace(head, {
        schema: 2, kind: 'save', operationId: data.operationId, input, data,
      }, fact);
    } catch (error) {
      if (fact !== undefined && error instanceof VersionStoreError && error.context.commit.kind === 'unknown') {
        throw new VersionStoreError(error.kind, error.message, {
          cause: error.cause,
          context: {
            ...error.context,
            stage: fact.stage,
            operationId: data.operationId,
            commit: fact.commit,
          },
        });
      }
      throw error;
    }
  }

  private saveContentionFailure(operationId: string): VersionStoreError {
    return structuredFailure('backend_failure', 'save operation record advanced too many times',
      failureContext('save_receipt', unknownCommit(), operationId));
  }

  /** Create-only retention for a new content candidate; a concurrent twin's OID is adopted. */
  private async retainCandidate(
    ref: string,
    commit: string,
    operationId: string,
    stage: 'save_commit' | 'publish_commit' = 'save_commit',
  ): Promise<{ commit: string; created: boolean }> {
    const cas = await this.gitExec(['update-ref', ref, commit, ZERO_SHA], {
      failure: failureContext(stage, notApplied(), operationId),
    });
    if (cas.ok) return { commit, created: true };
    const current = await this.git(['rev-parse', '--verify', `${ref}^{commit}`], {
      failure: failureContext('observe', unknownCommit(), operationId),
    });
    return { commit: current.stdout, created: false };
  }

  private async completeSave(
    head: OperationHead,
    version: string,
    noChange: boolean,
    message: string,
  ): Promise<SaveProgress> {
    const previous = this.saveData(head);
    if ((noChange && previous.baseTip !== version) || (!noChange && previous.candidate !== version)) {
      throw structuredFailure(
        'record_corrupt',
        'save completion does not match its captured/candidate facts',
        failureContext('save_receipt', applied(version), previous.operationId, [
          `version=${version}`, `noChange=${noChange}`, `baseTip=${previous.baseTip ?? '<absent>'}`,
          `candidate=${previous.candidate ?? '<absent>'}`,
        ]),
      );
    }
    const data: SaveRecord = { ...previous, status: 'completed', version, noChange };
    const result = await this.replaceSave(head, data, message, {
      stage: 'save_receipt', commit: applied(version),
    });
    if (result.kind === 'advanced') {
      const winner = this.saveData(result.head);
      if (winner.status === 'completed') {
        // The other writer owns the receipt. Adopt it only when the bound input
        // (checked by the journal) and terminal facts are identical.
        if (winner.version === version && winner.noChange === noChange) {
          return { kind: 'done', version: asVersionId(winner.version as string) };
        }
        throw structuredFailure(
          'record_corrupt',
          'concurrent save completion is incompatible with the applied candidate',
          failureContext('save_receipt', applied(version), previous.operationId, [
            `expectedVersion=${version}`, `expectedNoChange=${noChange}`,
            `observedVersion=${winner.version ?? '<absent>'}`, `observedNoChange=${String(winner.noChange)}`,
          ]),
        );
      }
      return { kind: 'advanced', head: result.head };
    }
    await emitVersionStoreAuditChecked(this.fs, {
      event: 'snapshot_version_saved',
      detail: { dir: this.repositoryDir, workspace: data.workspaceId, version, operationId: data.operationId, noChange },
    }, failureContext('save_receipt', applied(version), data.operationId), () => emitVersionStoreSaved(this.audit, {
      dir: this.repositoryDir, workspace: data.workspaceId, version,
      operationId: data.operationId, outcome: noChange ? 'no_change' : undefined,
    }));
    return { kind: 'done', version: asVersionId(version) };
  }

  private async saveConflict(record: SaveRecord, baseTip: string, currentTip: string, candidate: string): Promise<never> {
    const reason = `branch advanced concurrently: ${baseTip} -> ${currentTip}`;
    const failure = structuredFailure(
      'save_conflict',
      `workspace branch advanced concurrently: ${record.workspaceId}`,
      failureContext('save_commit', unknownCommit(), record.operationId, [
        `baseTip=${baseTip}`, `currentTip=${currentTip}`, `candidate=${candidate}`,
      ]),
    );
    return this.failAudited(failure, 'snapshot_version_save_failed', {
      dir: this.repositoryDir, reason, workspace: record.workspaceId, operationId: record.operationId,
    }, () => emitVersionStoreSaveFailed(this.audit, {
      dir: this.repositoryDir, reason, workspace: record.workspaceId, operationId: record.operationId,
    }));
  }

  /** Capture exactly once per attempt, into an index no other save can share. */
  private async captureSave(
    head: OperationHead,
    rec: WorkspaceRecord,
    opHash: string,
    message: string,
  ) {
    const record = this.saveData(head);
    const context = failureContext('capture', notApplied(), record.operationId);
    const indexFile = path.join(
      this.realGitDir,
      'version-store',
      'index',
      `save-${rec.workspaceId}-${opHash}-${newUuid()}.index`,
    );
    await this.fs.ensureDir(path.join(STATE_DIR, 'index'));

    // baseTip is read before read-tree/add/write-tree and is never refreshed.
    const tipAndTree = (await this.git(
      ['rev-parse', `${rec.branch}^{commit}`, `${rec.branch}^{tree}`],
      { failure: context },
    )).stdout;
    const [baseTip = '', baseTree = '', extra] = tipAndTree.split('\n');
    if (extra !== undefined || !SHA1_RE.test(baseTip) || !SHA1_RE.test(baseTree)) {
      throw structuredFailure('observation_failed', 'malformed workspace tip/tree listing',
        withEvidence(context, [`branch=${rec.branch}`, `output=${tipAndTree}`]));
    }
    await this.git(['--work-tree', rec.path, 'read-tree', baseTip], {
      cwd: rec.path, gitDir: rec.gitDir, indexFile, failure: context,
    });
    const add = await this.gitExec(['--work-tree', rec.path, 'add', '-A', '-f'], {
      cwd: rec.path, gitDir: rec.gitDir, indexFile, failure: context,
    });
    if (!add.ok) {
      const failure = gitBackendFailure(
        `git add failed (exit ${add.exitCode}): ${add.output.slice(0, 300)}`,
        add,
        context,
      );
      return this.failAudited(failure, 'snapshot_version_save_failed', {
        dir: this.repositoryDir, reason: add.output, workspace: rec.workspaceId, operationId: record.operationId,
      }, () => emitVersionStoreSaveFailed(this.audit, {
        dir: this.repositoryDir, reason: add.output, workspace: rec.workspaceId, operationId: record.operationId,
      }));
    }
    const tree = (await this.git(['--work-tree', rec.path, 'write-tree'], {
      cwd: rec.path, gitDir: rec.gitDir, indexFile, failure: context,
    })).stdout;
    const captured = await this.replaceSave(head, { ...record, status: 'captured', tree, baseTip }, message);
    return { captured, baseTip, baseTree };
  }

  private async readCommitTreeAndParents(
    commit: string,
    context: VersionFailureContext,
    diagnostics?: GitDiagnosticPolicy,
  ): Promise<{ tree: string; parentsLine: string; parents: string[] }> {
    const out = (await this.git(
      ['rev-list', '--no-commit-header', '--format=%T%n%H %P', '-n', '1', commit],
      { failure: context, diagnostics },
    )).stdout;
    const [tree = '', rawParentsLine = '', extra] = out.split('\n');
    const parentsLine = rawParentsLine.trim();
    if (extra !== undefined || !SHA1_RE.test(tree) || parentsLine === '') {
      throw structuredFailure('observation_failed', 'malformed commit tree/parents listing',
        withEvidence(context, [`commit=${commit}`, `output=${out}`]));
    }
    return { tree, parentsLine, parents: parentsLine.split(/\s+/) };
  }

  private async validateSaveCandidate(candidate: string, record: SaveRecord): Promise<void> {
    if (record.tree === undefined || record.baseTip === undefined) {
      throw structuredFailure(
        'record_corrupt',
        'save candidate has no captured tree/baseTip pair',
        failureContext('observe', unknownCommit(), record.operationId, [`candidate=${candidate}`]),
      );
    }
    const context = failureContext('observe', unknownCommit(), record.operationId);
    const { tree, parentsLine: parents } = await this.readCommitTreeAndParents(candidate, context);
    if (tree !== record.tree || parents !== `${candidate} ${record.baseTip}`) {
      throw structuredFailure(
        'record_corrupt',
        'retained save candidate does not match the selected capture',
        failureContext('observe', unknownCommit(), record.operationId, [
          `candidate=${candidate}`, `expectedTree=${record.tree}`, `observedTree=${tree}`,
          `expectedParents=${candidate} ${record.baseTip}`, `observedParents=${parents}`,
        ]),
      );
    }
  }

  private async saveCandidateApplied(
    candidate: string,
    tip: string,
    operationId: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<boolean> {
    if (candidate === tip) return true;
    const won = await this.gitExec(['merge-base', '--is-ancestor', candidate, tip], {
      failure: failureContext('observe', unknownCommit(), operationId), diagnostics,
    });
    if (won.ok) return true;
    if (won.exitCode === 1) return false;
    throw gitBackendFailure(
      `git merge-base failed: ${won.output.slice(0, 300)}`,
      won,
      failureContext('observe', unknownCommit(), operationId),
    );
  }

  private saveCasObservationFailure(
    message: string,
    cause: unknown,
    original: unknown,
    record: SaveRecord,
  ): VersionStoreError {
    return structuredFailure(
      'observation_failed',
      message,
      failureContext('observe', unknownCommit(), record.operationId),
      original === undefined ? cause : new AggregateError([original, cause], 'save CAS and reconciliation both failed'),
    );
  }

  private saveCasExceptionWithFact(error: unknown, candidate: string, record: SaveRecord): VersionStoreError {
    if (error instanceof VersionStoreError) {
      return new VersionStoreError(error.kind, error.message, {
        cause: error.cause,
        context: { ...error.context, commit: applied(candidate) },
      });
    }
    return structuredFailure(
      'backend_failure',
      'save branch update failed after its outcome became unknown',
      failureContext('save_commit', applied(candidate), record.operationId),
      error,
    );
  }

  /** Unknown CAS outcomes are reconciled, never relabelled as conflict from tip alone. */
  private async reconcileSaveCasException(
    head: OperationHead,
    rec: WorkspaceRecord,
    candidate: string,
    original: unknown,
  ): Promise<never> {
    const record = this.saveData(head);
    if (original instanceof VersionStoreError && original.context.commit.kind === 'applied') throw original;
    const now = await this.gitExec(['rev-parse', '--verify', '--quiet', `${rec.branch}^{commit}`], {
      failure: failureContext('observe', unknownCommit(), record.operationId),
    }).catch(error => {
      throw this.saveCasObservationFailure('failed to read workspace tip after save CAS failure', error, original, record);
    });
    if (!now.ok) {
      throw this.saveCasObservationFailure(
        'failed to resolve workspace tip after save CAS failure',
        now.cause,
        original,
        record,
      );
    }
    let won: boolean;
    try {
      won = await this.saveCandidateApplied(candidate, now.stdout, record.operationId, this.ownedDiagnostics());
    } catch (error) {
      throw this.saveCasObservationFailure(
        'failed to reconcile candidate ancestry after save CAS failure',
        error,
        original,
        record,
      );
    }
    if (won) throw this.saveCasExceptionWithFact(original, candidate, record);
    throw original;
  }

  private async applySavedCandidate(
    head: OperationHead,
    rec: WorkspaceRecord,
    message: string,
  ): Promise<SaveProgress> {
    const record = this.saveData(head);
    const candidate = record.candidate;
    const baseTip = record.baseTip;
    if (candidate === undefined || baseTip === undefined) {
      throw structuredFailure(
        'record_corrupt',
        'prepared save has no candidate/baseTip pair',
        failureContext('observe', unknownCommit(), record.operationId),
      );
    }

    let cas: GitResult;
    try {
      cas = await this.gitExec(['update-ref', rec.branch, candidate, baseTip], {
        failure: failureContext('save_commit', unknownCommit(), record.operationId),
        successCommit: applied(candidate),
      });
    } catch (error) {
      return this.reconcileSaveCasException(head, rec, candidate, error);
    }
    if (cas.ok) return this.completeSave(head, candidate, false, message);

    // A normal non-zero CAS can be contention or a backend/lock failure. Read a
    // fixed tip and test ancestry before deciding; a twin may have applied the
    // same candidate and the branch may since have advanced again.
    const now = await this.gitExec(['rev-parse', '--verify', '--quiet', `${rec.branch}^{commit}`], {
      failure: failureContext('observe', unknownCommit(), record.operationId),
    });
    if (!now.ok) {
      throw this.saveCasObservationFailure(
        'failed to resolve workspace tip after save CAS rejection',
        now.cause,
        cas,
        record,
      );
    }
    let won: boolean;
    try {
      won = await this.saveCandidateApplied(candidate, now.stdout, record.operationId, this.ownedDiagnostics());
    } catch (error) {
      throw this.saveCasObservationFailure(
        'failed to reconcile candidate ancestry after save CAS rejection',
        error,
        cas,
        record,
      );
    }
    if (won) return this.completeSave(head, candidate, false, message);
    if (now.stdout !== baseTip) return this.saveConflict(record, baseTip, now.stdout, candidate);
    const failure = gitBackendFailure(
      `branch update failed: ${cas.output.slice(0, 300)}`,
      cas,
      failureContext('save_commit', unknownCommit(), record.operationId),
    );
    return this.failAudited(failure, 'snapshot_version_save_failed', {
      dir: this.repositoryDir, reason: cas.output, workspace: rec.workspaceId, operationId: record.operationId,
    }, () => emitVersionStoreSaveFailed(this.audit, {
      dir: this.repositoryDir, reason: cas.output, workspace: rec.workspaceId, operationId: record.operationId,
    }));
  }

  private async resumeSave(
    initialHead: OperationHead,
    rec: WorkspaceRecord,
    opHash: string,
    message: string,
  ): Promise<VersionId> {
    let head = initialHead;
    let contention = 0;
    const knownBaseTrees = new Map<string, string>();
    const candidateRef = `${CANDIDATE_REF_PREFIX}${sha256Hex(initialHead.record.operationId)}/save`;
    const legacyAttemptRef = `${SAVE_ATTEMPT_REF_PREFIX}${rec.workspaceId}-${opHash.slice(0, 16)}`;
    const advanced = (next: OperationHead, operationId: string): void => {
      head = next;
      contention++;
      if (contention >= OPERATION_RECORD_MAX_ATTEMPTS) throw this.saveContentionFailure(operationId);
    };

    for (;;) {
      const record = this.saveData(head);
      if (record.status === 'completed') return asVersionId(record.version as string);
      const stage = saveRecordStage(record);

      if (stage === 'claimed') {
        const { captured, baseTip, baseTree } = await this.captureSave(head, rec, opHash, message);
        head = captured.head;
        if (captured.kind === 'written') knownBaseTrees.set(baseTip, baseTree);
        if (captured.kind === 'advanced') advanced(captured.head, record.operationId);
        continue;
      }

      if (stage === 'candidate') {
        const appliedCandidate = await this.applySavedCandidate(head, rec, message);
        if (appliedCandidate.kind === 'done') return appliedCandidate.version;
        advanced(appliedCandidate.head, record.operationId);
        continue;
      }

      // The selected capture, not a losing local variable or a fresh branch tip,
      // decides both noChange and the candidate's parent.
      const tree = record.tree as string;
      const baseTip = record.baseTip as string;
      const baseTree = knownBaseTrees.get(baseTip) ?? (await this.git(
        ['rev-parse', '--verify', `${baseTip}^{tree}`],
        { failure: failureContext('save_commit', notApplied(), record.operationId) },
      )).stdout;
      if (tree === baseTree) {
        const completed = await this.completeSave(head, baseTip, true, message);
        if (completed.kind === 'done') return completed.version;
        advanced(completed.head, record.operationId);
        continue;
      }

      let candidate: string | undefined;
      let createdNow = false;
      const context = failureContext('observe', unknownCommit(), record.operationId);
      const existingRefs = await this.git(
        ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)', candidateRef, legacyAttemptRef],
        { failure: context, raw: true },
      );
      if (existingRefs.stdout !== '') {
        const byRef = new Map<string, string>();
        for (const line of existingRefs.stdout.split('\n').filter(Boolean)) {
          const [refName = '', oid = '', objType = ''] = line.split('\0');
          if (objType === 'commit' && SHA1_RE.test(oid)) byRef.set(refName, oid);
        }
        candidate = byRef.get(candidateRef) ?? byRef.get(legacyAttemptRef);
      }

      if (candidate === undefined) {
        const commitMessage = `${message}

workspace: ${rec.workspaceId}
operation-id: ${record.operationId}
`;
        const proposed = (await this.git(['commit-tree', tree, '-p', baseTip, '-m', commitMessage], {
          failure: failureContext('save_commit', notApplied(), record.operationId),
        })).stdout;
        const retained = await this.retainCandidate(candidateRef, proposed, record.operationId);
        candidate = retained.commit;
        createdNow = retained.created;
      }
      if (!SHA1_RE.test(candidate)) {
        throw structuredFailure(
          'record_corrupt',
          'retained save candidate is not a commit OID',
          failureContext('observe', unknownCommit(), record.operationId, [`candidate=${candidate}`]),
        );
      }
      if (!createdNow) await this.validateSaveCandidate(candidate, record);
      const prepared = await this.replaceSave(head, { ...record, status: 'candidate', candidate }, message);
      head = prepared.head;
      if (prepared.kind === 'advanced') advanced(prepared.head, record.operationId);
      // Always re-read the CAS-selected candidate before applying it.
    }
  }

  async save(input: { workspaceId: string; operationId: OperationId; message: string }): Promise<VersionId> {
    validateOperationId(input.operationId);
    if (typeof input.message !== 'string' || input.message.length === 0 || input.message.length > MAX_MESSAGE_CHARS) {
      throw structuredFailure('invalid_argument', `message must be a non-empty string of at most ${MAX_MESSAGE_CHARS} chars`,
        failureContext('validate', notApplied(), input.operationId));
    }
    const rec = await this.loadWorkspaceRecord(input.workspaceId,
      failureContext('observe', unknownCommit(), input.operationId), true);
    const opHash = sha256Hex(`save:${rec.workspaceId}:${input.operationId}`);
    const operationInput: OperationInput = {
      kind: 'save', operationId: input.operationId, workspaceId: rec.workspaceId,
      message: input.message, messageSha256: sha256Hex(input.message),
    };
    const data: SaveRecord = {
      schema: 1, kind: 'save', operationId: input.operationId, workspaceId: rec.workspaceId,
      messageSha256: sha256Hex(input.message), status: 'claimed',
    };
    const initial: OperationRecord = {
      schema: 2, kind: 'save', operationId: input.operationId, input: operationInput, data,
    };
    const head = await this.journal.claim(operationInput, initial);
    return this.resumeSave(head, rec, opHash, input.message);
  }

  // ========================================================================
  // publish（phase 1918 Step C）：按路径条件发布，CAS 是唯一提交点
  // ========================================================================

  /** 该 prefix 最近一次发布变更的版本身份（TREESAME 简化，改后改回仍产生新身份） */
  private async pathRevisionOf(
    version: string,
    prefix: string,
    context: VersionFailureContext,
  ): Promise<VersionId | null> {
    const r = await this.gitExec(['rev-list', '--first-parent', '-n', '1', version, '--', prefix], {
      failure: context,
    });
    if (!r.ok) {
      throw gitBackendFailure(`git rev-list failed: ${r.output.slice(0, 300)}`, r, context);
    }
    return r.stdout === '' ? null : asVersionId(r.stdout);
  }

  /** 私有 index 组合：最新 published tree 替换该子树，其他子树原样保留 */
  private async composeTree(
    published: string,
    candidate: string,
    prefix: string,
    indexFile: string,
    context: VersionFailureContext,
  ): Promise<string> {
    await this.git(['read-tree', published], { indexFile, failure: context });
    await this.git(['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', prefix], { indexFile, failure: context });
    const sub = await this.gitExec(['rev-parse', '--verify', '--quiet', `${candidate}:${prefix}`], {
      failure: context,
    });
    if (sub.ok) {
      if (sub.stdout === '') {
        throw structuredFailure('backend_failure', 'candidate prefix resolved to an empty object id', context);
      }
      await this.git(['read-tree', `--prefix=${prefix}/`, sub.stdout], { indexFile, failure: context });
    } else if (sub.exitCode !== 1 || (sub.stdout ?? '') !== '' || (sub.stderr ?? '') !== '') {
      // Only rev-parse's quiet, empty exit-1 result proves that the prefix is absent.
      throw gitBackendFailure('failed to resolve candidate prefix without deleting it', sub, context);
    }
    return (await this.git(['write-tree'], { indexFile, failure: context })).stdout;
  }

  private async validatePublishCandidate(
    commit: string, record: PublishRecord, indexFile: string,
  ): Promise<{ commit: string; base: string }> {
    const context = failureContext('publish_commit', unknownCommit(), record.operationId);
    const { tree: actualTree, parents } = await this.readCommitTreeAndParents(commit, context);
    if (parents.length !== 2 || parents[0] !== commit || !SHA1_RE.test(parents[1])) {
      throw structuredFailure('record_corrupt', 'retained publish candidate must have one parent',
        withEvidence(context, [`commit=${commit}`, `parents=${parents.join(' ')}`]));
    }
    const base = parents[1];
    const expectedTree = await this.composeTree(base, record.candidate,
      record.prefix, indexFile, context);
    if (actualTree !== expectedTree) {
      throw structuredFailure('record_corrupt', 'retained publish candidate has an unexpected tree',
        withEvidence(context, [`commit=${commit}`, `base=${base}`,
          `expectedTree=${expectedTree}`, `actualTree=${actualTree}`]));
    }
    return { commit, base };
  }

  private publishData(head: OperationHead): PublishRecord {
    if (head.record.kind !== 'publish') throw new Error('journal kind invariant');
    return head.record.data;
  }

  private publishResult(record: PublishRecord | RootPublishRecord): PublishResult {
    const result = record.result as PublishRecordResult;
    return result.kind === 'published'
      ? { kind: 'published', version: asVersionId(result.version) }
      : {
          kind: 'conflict', current: asVersionId(result.current),
          retainedCandidate: asVersionId(result.retainedCandidate),
        };
  }

  private async replacePublish(
    head: OperationHead,
    data: PublishRecord,
    metadata: string,
    fact?: { stage: string; commit: CommitFact },
    guard?: RefGuard,
  ): Promise<GuardedReplaceResult> {
    if (head.record.kind !== 'publish') throw new Error('journal kind invariant');
    const input = head.record.input.metadata === null
      ? { ...head.record.input, metadata, metadataSha256: sha256Hex(metadata) }
      : head.record.input;
    const next: OperationRecord = {
      schema: 2, kind: 'publish', operationId: data.operationId, input, data,
    };
    try {
      return guard === undefined
        ? await this.journal.replace(head, next, fact)
        : await this.journal.replaceIfRef(head, next, guard, fact);
    } catch (error) {
      if (fact !== undefined && error instanceof VersionStoreError && error.context.commit.kind === 'unknown') {
        throw new VersionStoreError(error.kind, error.message, {
          cause: error.cause,
          context: {
            ...error.context,
            stage: fact.stage,
            operationId: data.operationId,
            commit: fact.commit,
          },
        });
      }
      throw error;
    }
  }

  /** Reconcile every selected attempt; commit messages and bounded history scans are not facts. */
  private async inspectKnownPublication(
    record: PublishRecord | RootPublishRecord,
    publishedHead: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<VersionId | null> {
    let appliedVersion: VersionId | null = null;
    for (const attempt of record.attempts) {
      const context = failureContext(
        'observe', appliedVersion === null ? unknownCommit() : applied(appliedVersion), record.operationId,
        [`attempt=${attempt.commit}`, `base=${attempt.base}`],
      );
      const parents = (await this.git(['rev-list', '--parents', '-n', '1', attempt.commit], {
        failure: context, diagnostics,
      })).stdout.split(/\s+/);
      if (parents.length !== 2 || parents[0] !== attempt.commit || !SHA1_RE.test(parents[1])
        || parents[1] !== attempt.base) {
        const actualBase = parents.length === 2 && SHA1_RE.test(parents[1]) ? parents[1] : '<not-unique>';
        throw structuredFailure('record_corrupt', 'publish attempt base does not match its real parent',
          withEvidence(context, [
            `commit=${attempt.commit}`, `recordedBase=${attempt.base}`, `actualBase=${actualBase}`,
            `parents=${parents.join(' ')}`,
          ]));
      }
      const ancestor = await this.gitExec(['merge-base', '--is-ancestor', attempt.commit, publishedHead], {
        failure: context, diagnostics,
      });
      if (ancestor.ok) {
        if (appliedVersion !== null && appliedVersion !== attempt.commit) {
          throw structuredFailure(
            'record_corrupt',
            'multiple publish attempts from one operation are applied',
            withEvidence(context, [`applied=${appliedVersion}`, `alsoApplied=${attempt.commit}`]),
          );
        }
        appliedVersion = asVersionId(attempt.commit);
        continue;
      }
      if (ancestor.exitCode !== 1) {
        throw gitBackendFailure(
          `git merge-base failed while reconciling publish attempt: ${ancestor.output.slice(0, 300)}`,
          ancestor,
          context,
        );
      }
    }
    return appliedVersion;
  }

  private publishObservationFailure(
    message: string,
    observation: unknown,
    original: unknown,
    operationId: string,
  ): VersionStoreError {
    return structuredFailure(
      'observation_failed',
      message,
      failureContext('observe', unknownCommit(), operationId),
      new AggregateError([original, observation], 'publish CAS and reconciliation both failed'),
    );
  }

  private async publishedHeadAfterCasFailure(
    operationId: string,
    original: unknown,
  ): Promise<string> {
    const observed = await this.gitExec(['rev-parse', '--verify', `${PUBLISHED_REF}^{commit}`], {
      failure: failureContext('observe', unknownCommit(), operationId),
    }).catch(error => {
      throw this.publishObservationFailure('failed to read published head after publish CAS failure', error, original, operationId);
    });
    if (!observed.ok) {
      throw this.publishObservationFailure(
        'failed to resolve published head after publish CAS failure', observed.cause, original, operationId,
      );
    }
    return observed.stdout;
  }

  private async operationHeadAfterCasFailure(
    current: OperationHead,
    original: unknown,
  ): Promise<OperationHead> {
    try {
      const observed = await this.journal.readConfirmedForAction(current.record.operationId);
      if (observed === null) throw new Error('operation ref disappeared during publish CAS reconciliation');
      return observed;
    } catch (error) {
      if (error instanceof VersionStoreError) {
        throw new VersionStoreError(error.kind, error.message, {
          cause: new AggregateError([original, error], 'publish CAS and operation adoption failed'),
          context: error.context,
        });
      }
      throw this.publishObservationFailure(
        'failed to read operation record after publish CAS failure', error, original, current.record.operationId,
      );
    }
  }

  private async knownPublicationAfterCasFailure(
    record: PublishRecord | RootPublishRecord,
    publishedHead: string,
    original: unknown,
  ): Promise<VersionId | null> {
    try {
      return await this.inspectKnownPublication(record, publishedHead, this.ownedDiagnostics());
    } catch (error) {
      if (error instanceof VersionStoreError && error.kind === 'record_corrupt') throw error;
      throw this.publishObservationFailure(
        'failed to reconcile publish attempts after publish CAS failure', error, original, record.operationId,
      );
    }
  }

  private async readPublishedHead(
    operationId: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<string> {
    return (await this.git(['rev-parse', '--verify', `${PUBLISHED_REF}^{commit}`], {
      failure: failureContext('observe', unknownCommit(), operationId), diagnostics,
    })).stdout;
  }

  private async readPublishedHeadAndTree(
    operationId: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<{ head: string; tree: string }> {
    const context = failureContext('observe', unknownCommit(), operationId);
    const out = (await this.git(
      ['rev-parse', `${PUBLISHED_REF}^{commit}`, `${PUBLISHED_REF}^{tree}`],
      { failure: context, diagnostics },
    )).stdout;
    const [head = '', tree = '', extra] = out.split('\n');
    if (extra !== undefined || !SHA1_RE.test(head) || !SHA1_RE.test(tree)) {
      throw structuredFailure('observation_failed', 'malformed published head/tree listing',
        withEvidence(context, [`output=${out}`]));
    }
    return { head, tree };
  }

  private async publishVersionAncestor(
    version: string,
    publishedHead: string,
    operationId: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<boolean> {
    if (version === publishedHead) return true;
    const context = failureContext('observe', unknownCommit(), operationId,
      [`version=${version}`, `publishedHead=${publishedHead}`]);
    const ancestor = await this.gitExec(
      ['merge-base', '--is-ancestor', version, publishedHead], { failure: context, diagnostics },
    );
    if (ancestor.ok) return true;
    if (ancestor.exitCode === 1) return false;
    throw gitBackendFailure('failed to validate completed publish ancestry', ancestor, context);
  }

  private async prefixObject(
    version: string,
    prefix: string,
    operationId: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<string | null> {
    const context = failureContext('observe', unknownCommit(), operationId,
      [`version=${version}`, `prefix=${prefix}`]);
    const object = await this.gitExec(['rev-parse', '--verify', '--quiet', `${version}:${prefix}`], {
      failure: context, diagnostics,
    });
    if (object.ok) {
      if (object.stdout === '') throw structuredFailure('observation_failed', 'prefix resolved to an empty object id', context);
      return object.stdout;
    }
    if (object.exitCode === 1 && (object.stdout ?? '') === '' && (object.stderr ?? '') === '') return null;
    throw gitBackendFailure('failed to compare completed noChange prefix content', object, context);
  }

  /** A persisted terminal result must agree with the attempts against one immutable head. */
  private async validateCompletedPublication(
    record: PublishRecord,
    publishedHead: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<void> {
    const result = record.result as PublishRecordResult;
    const known = await this.inspectKnownPublication(record, publishedHead, diagnostics);
    if (result.kind === 'conflict') {
      if (known !== null) {
        throw structuredFailure(
          'record_corrupt', 'completed publish conflict contradicts an applied attempt',
          failureContext('observe', applied(known), record.operationId,
            [`publishedHead=${publishedHead}`, `applied=${known}`, `recordedCurrent=${result.current}`]),
        );
      }
      return;
    }
    if (known !== null) {
      if (result.version !== known) {
        throw structuredFailure(
          'record_corrupt', 'completed publish result does not name the applied attempt',
          failureContext('observe', applied(known), record.operationId,
            [`publishedHead=${publishedHead}`, `applied=${known}`, `recorded=${result.version}`]),
        );
      }
      return;
    }
    if (record.attempts.some(attempt => attempt.commit === result.version)) {
      throw structuredFailure(
        'record_corrupt', 'completed publish names an attempt that is not applied',
        failureContext('observe', unknownCommit(), record.operationId,
          [`publishedHead=${publishedHead}`, `recorded=${result.version}`]),
      );
    }

    // A noChange result may name the base rather than an attempt. It remains
    // valid only at an ancestor whose selected prefix equals the candidate.
    if (!await this.publishVersionAncestor(result.version, publishedHead, record.operationId, diagnostics)) {
      throw structuredFailure(
        'record_corrupt', 'completed noChange result is not an ancestor of the observed head',
        failureContext('observe', unknownCommit(), record.operationId,
          [`publishedHead=${publishedHead}`, `recorded=${result.version}`]),
      );
    }
    const publishedPrefix = await this.prefixObject(result.version, record.prefix, record.operationId, diagnostics);
    const candidatePrefix = await this.prefixObject(record.candidate, record.prefix, record.operationId, diagnostics);
    if (publishedPrefix !== candidatePrefix) {
      throw structuredFailure(
        'record_corrupt', 'completed noChange result does not match candidate prefix content',
        failureContext('observe', applied(result.version), record.operationId, [
          `publishedHead=${publishedHead}`, `recorded=${result.version}`,
          `publishedPrefix=${publishedPrefix ?? '<absent>'}`, `candidatePrefix=${candidatePrefix ?? '<absent>'}`,
        ]),
      );
    }
  }

  private async completePublish(
    head: OperationHead,
    result: PublishRecordResult,
    metadata: string,
    observedHead: string,
    outcome?: 'recovered',
  ): Promise<
    | { kind: 'done'; result: PublishResult }
    | { kind: 'advanced' | 'retry'; head: OperationHead }
  > {
    const previous = this.publishData(head);
    const data: PublishRecord = { ...previous, status: 'completed', result };
    const written = await this.replacePublish(head, data, metadata, {
      stage: 'publish_receipt', commit: result.kind === 'published' ? applied(result.version) : notApplied(),
    }, { ref: PUBLISHED_REF, expected: observedHead });
    if (written.kind !== 'written') return { kind: written.kind, head: written.head };
    const commit = result.kind === 'published' ? applied(result.version) : notApplied();
    const context = failureContext('publish_receipt', commit, data.operationId);
    if (result.kind === 'published') {
      await emitVersionStoreAuditChecked(this.fs, {
        event: 'snapshot_version_published',
        detail: {
          dir: this.repositoryDir, prefix: data.prefix, version: result.version,
          operationId: data.operationId, outcome,
        },
      }, context, () => emitVersionStorePublished(this.audit, {
        dir: this.repositoryDir, prefix: data.prefix, version: result.version,
        operationId: data.operationId, outcome,
      }));
    } else {
      await emitVersionStoreAuditChecked(this.fs, {
        event: 'snapshot_version_publish_conflict',
        detail: {
          dir: this.repositoryDir, prefix: data.prefix, current: result.current,
          candidate: result.retainedCandidate, operationId: data.operationId,
        },
      }, context, () => emitVersionStorePublishConflict(this.audit, {
        dir: this.repositoryDir, prefix: data.prefix, current: result.current,
        candidate: result.retainedCandidate, operationId: data.operationId,
      }));
    }
    return { kind: 'done', result: this.publishResult(data) };
  }

  async publish(input: PublishInput): Promise<PublishResult> {
    validateOperationId(input.operationId);
    const prefix = validatePrefix(input.prefix);
    const candidate = await this.requireCommit(input.candidate, 'candidate',
      failureContext('validate', notApplied(), input.operationId));
    if (input.expectedPathRevision !== null) {
      await this.requireCommit(input.expectedPathRevision, 'expectedPathRevision',
        failureContext('validate', notApplied(), input.operationId));
    }
    if (typeof input.metadata !== 'string' || input.metadata.length > MAX_METADATA_CHARS) {
      throw structuredFailure('invalid_argument', `metadata must be a string of at most ${MAX_METADATA_CHARS} chars`,
        failureContext('validate', notApplied(), input.operationId));
    }
    const operationInput: OperationInput = {
      kind: 'publish', operationId: input.operationId, candidate, prefix,
      expectedPathRevision: input.expectedPathRevision as string | null,
      metadata: input.metadata, metadataSha256: sha256Hex(input.metadata),
    };
    const prepared: PublishRecord = {
      schema: 1, kind: 'publish', operationId: input.operationId, candidate, prefix,
      expectedPathRevision: input.expectedPathRevision as string | null,
      metadataSha256: sha256Hex(input.metadata), metadata: input.metadata, status: 'prepared', attempts: [],
    };
    let operationHead = await this.journal.claim(operationInput, {
      schema: 2, kind: 'publish', operationId: input.operationId, input: operationInput, data: prepared,
    });
    const opHash = sha256Hex(`publish:${input.operationId}`);
    let publishAttempts = 0;
    let recordContention = 0;

    const advanced = (head: OperationHead): boolean => {
      operationHead = head;
      recordContention++;
      return recordContention >= OPERATION_RECORD_MAX_ATTEMPTS;
    };
    const finish = async (
      result: PublishRecordResult,
      observedHead: string,
      outcome?: 'recovered',
    ): Promise<'continue' | 'break' | PublishResult> => {
      const completed = await this.completePublish(operationHead, result, input.metadata, observedHead, outcome);
      if (completed.kind === 'done') return completed.result;
      return advanced(completed.head) ? 'break' : 'continue';
    };

    while (publishAttempts < PUBLISH_MAX_ATTEMPTS && recordContention < OPERATION_RECORD_MAX_ATTEMPTS) {
      // Every read/composition/terminal guard in this round uses this one SHA.
      const { head: publishedHead, tree: headTree } = await this.readPublishedHeadAndTree(
        input.operationId, this.ownedDiagnostics(),
      );
      const record = this.publishData(operationHead);
      if (record.status === 'completed') {
        await this.validateCompletedPublication(record, publishedHead, this.ownedDiagnostics());
        return this.publishResult(record);
      }

      // Journal-bound attempts are the only recovery identity. Check all of them
      // against the frozen head before constructing another candidate.
      const known = await this.inspectKnownPublication(record, publishedHead, this.ownedDiagnostics());
      if (known !== null) {
        const finished = await finish({ kind: 'published', version: known }, publishedHead, 'recovered');
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      const currentRevision = await this.pathRevisionOf(publishedHead, prefix,
        failureContext('observe', unknownCommit(), input.operationId));
      if (currentRevision !== input.expectedPathRevision) {
        const finished = await finish({
          kind: 'conflict', current: publishedHead, retainedCandidate: record.candidate,
        }, publishedHead);
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      const forkPoint = (await this.git(['merge-base', record.candidate, publishedHead], {
        failure: failureContext('publish_commit', notApplied(), input.operationId),
      })).stdout;
      const diff = await this.git(['diff', '--name-only', '-z', forkPoint, record.candidate], {
        failure: failureContext('publish_commit', notApplied(), input.operationId),
      });
      for (const changed of diff.stdout.split('\0').filter(Boolean)) {
        if (changed !== prefix && !changed.startsWith(`${prefix}/`)) {
          const failure = structuredFailure('candidate_out_of_scope',
            `candidate modifies path outside prefix: ${changed}`,
            failureContext('validate', notApplied(), input.operationId,
              [`path=${changed}`, `candidate=${record.candidate}`]));
          return this.failAudited(failure, 'snapshot_version_publish_failed', {
            dir: this.repositoryDir, reason: `candidate modifies path outside prefix: ${changed}`,
            prefix, operationId: input.operationId,
          }, () => emitVersionStorePublishFailed(this.audit, {
            dir: this.repositoryDir, reason: `candidate modifies path outside prefix: ${changed}`,
            prefix, operationId: input.operationId,
          }));
        }
      }

      const indexFile = path.join(this.realGitDir, 'version-store', 'index',
        `publish-${opHash.slice(0, 16)}-${newUuid()}.index`);
      await this.fs.ensureDir(path.join(STATE_DIR, 'index'));
      const newTree = await this.composeTree(publishedHead, record.candidate, prefix, indexFile,
        failureContext('publish_commit', notApplied(), input.operationId));
      if (newTree === headTree) {
        // noChange is still a terminal fact selected by the journal revision CAS.
        const finished = await finish({ kind: 'published', version: publishedHead }, publishedHead);
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      const newCommit = (await this.git([
        'commit-tree', newTree, '-p', publishedHead, '-m',
        `publish ${prefix}

operation-id: ${input.operationId}
metadata-sha256: ${record.metadataSha256}
`,
      ], { failure: failureContext('publish_commit', notApplied(), input.operationId) })).stdout;
      const candidateRef = `${CANDIDATE_REF_PREFIX}${sha256Hex(input.operationId)}/publish-${record.attempts.length}`;
      const retained = await this.retainCandidate(candidateRef, newCommit, input.operationId, 'publish_commit');
      const attempt = retained.created
        ? { commit: retained.commit, base: publishedHead }
        : await this.validatePublishCandidate(retained.commit, record, indexFile);
      const selected: PublishRecord = {
        ...record, attempts: [...record.attempts, attempt],
      };
      const written = await this.replacePublish(operationHead, selected, input.metadata);
      if (written.kind === 'retry') throw new Error('unguarded publish attempt retry invariant');
      operationHead = written.head;
      if (written.kind === 'advanced') {
        // A journal loser never applies its unselected local candidate.
        if (advanced(operationHead)) break;
        continue;
      }
      if (attempt.base !== publishedHead) {
        // The retained candidate is valid on its real base, but stale for this round.
        publishAttempts++;
        continue;
      }

      let cas: GitResult;
      try {
        cas = await this.gitExec(['update-ref', '--stdin'], {
          stdin: guardedRefTransaction({
            ref: PUBLISHED_REF, next: attempt.commit, expected: attempt.base,
          }, { ref: operationRef(input.operationId), expected: operationHead.revision }),
          failure: failureContext('publish_commit', unknownCommit(), input.operationId),
          successCommit: applied(attempt.commit),
        });
      } catch (error) {
        if (error instanceof VersionStoreError && error.context.commit.kind === 'applied') throw error;
        const observedHead = await this.publishedHeadAfterCasFailure(input.operationId, error);
        const latest = await this.operationHeadAfterCasFailure(operationHead, error);
        const operationAdvanced = latest.revision !== operationHead.revision;
        if (operationAdvanced && advanced(latest)) break;
        if (operationAdvanced && this.publishData(latest).status === 'completed') continue;
        const appliedVersion = await this.knownPublicationAfterCasFailure(
          this.publishData(latest), observedHead, error,
        );
        if (appliedVersion !== null) {
          const finished = await finish({ kind: 'published', version: appliedVersion }, observedHead, 'recovered');
          if (finished === 'continue') continue;
          if (finished === 'break') break;
          return finished;
        }
        throw error;
      }

      if (cas.ok) {
        // The terminal transaction must verify the commit that this CAS applied,
        // not the older P used to compose the attempt.
        const finished = await finish({ kind: 'published', version: attempt.commit }, attempt.commit);
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      const observedHead = await this.publishedHeadAfterCasFailure(input.operationId, cas.cause);
      const latest = await this.operationHeadAfterCasFailure(operationHead, cas.cause);
      const operationAdvanced = latest.revision !== operationHead.revision;
      if (operationAdvanced && advanced(latest)) break;
      if (operationAdvanced && this.publishData(latest).status === 'completed') continue;
      const appliedVersion = await this.knownPublicationAfterCasFailure(
        this.publishData(latest), observedHead, cas.cause,
      );
      if (appliedVersion !== null) {
        const finished = await finish({ kind: 'published', version: appliedVersion }, observedHead, 'recovered');
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }
      if (operationAdvanced) continue;
      if (observedHead !== publishedHead) {
        publishAttempts++;
        continue;
      }
      if (isExactRefLock(cas, this.realGitDir, [PUBLISHED_REF, operationRef(input.operationId)])) {
        publishAttempts++;
        continue;
      }
      throw gitBackendFailure(
        `published ref update failed without contention or an exact ref lock: ${cas.output.slice(0, 300)}`,
        cas,
        failureContext('publish_commit', notApplied(), input.operationId),
      );
    }

    const exhaustedHead = await this.journal.readConfirmedForAction(input.operationId);
    if (exhaustedHead === null) {
      throw structuredFailure('observation_failed', 'operation ref disappeared at publish budget exhaustion',
        failureContext('observe', unknownCommit(), input.operationId));
    }
    operationHead = exhaustedHead;
    const publishedHead = await this.readPublishedHead(input.operationId, this.ownedDiagnostics());
    const record = this.publishData(operationHead);
    if (record.status === 'completed') {
      await this.validateCompletedPublication(record, publishedHead, this.ownedDiagnostics());
      return this.publishResult(record);
    }
    const appliedAtExhaustion = await this.inspectKnownPublication(record, publishedHead, this.ownedDiagnostics());
    if (appliedAtExhaustion !== null) {
      throw structuredFailure(
        'backend_failure',
        'publish is applied but its completion record could not be selected',
        failureContext('publish_receipt', applied(appliedAtExhaustion), input.operationId),
      );
    }
    await emitVersionStoreAuditChecked(this.fs, {
      event: 'snapshot_version_publish_busy',
      detail: { dir: this.repositoryDir, prefix, operationId: input.operationId, attempts: record.attempts.length },
    }, failureContext('publish_commit', unknownCommit(), input.operationId), () => emitVersionStorePublishBusy(this.audit, {
      dir: this.repositoryDir, prefix, operationId: input.operationId, attempts: record.attempts.length,
    }));
    return { kind: 'busy', operationId: input.operationId };
  }

  private rootPublishData(head: OperationHead): RootPublishRecord {
    if (head.record.kind !== 'root_publish') throw new Error('journal kind invariant');
    return head.record.data;
  }

  private async replaceRootPublish(
    head: OperationHead,
    data: RootPublishRecord,
    fact?: { stage: string; commit: CommitFact },
    guard?: RefGuard,
  ): Promise<GuardedReplaceResult> {
    if (head.record.kind !== 'root_publish') throw new Error('journal kind invariant');
    const next: OperationRecord = {
      schema: 2, kind: 'root_publish', operationId: data.operationId, input: head.record.input, data,
    };
    try {
      return guard === undefined
        ? await this.journal.replace(head, next, fact)
        : await this.journal.replaceIfRef(head, next, guard, fact);
    } catch (error) {
      if (fact !== undefined && error instanceof VersionStoreError && error.context.commit.kind === 'unknown') {
        throw new VersionStoreError(error.kind, error.message, {
          cause: error.cause,
          context: {
            ...error.context,
            stage: fact.stage,
            operationId: data.operationId,
            commit: fact.commit,
          },
        });
      }
      throw error;
    }
  }

  private async completeRootPublish(
    head: OperationHead,
    result: PublishRecordResult,
    observedHead: string,
    outcome?: 'recovered',
  ): Promise<
    | { kind: 'done'; result: PublishResult }
    | { kind: 'advanced'; head: OperationHead }
    | { kind: 'retry'; head: OperationHead; reason: 'guard_changed' | 'ref_locked' }
  > {
    const previous = this.rootPublishData(head);
    const data: RootPublishRecord = { ...previous, status: 'completed', result };
    const written = await this.replaceRootPublish(head, data, {
      stage: 'publish_receipt', commit: result.kind === 'published' ? applied(result.version) : notApplied(),
    }, { ref: PUBLISHED_REF, expected: observedHead });
    if (written.kind !== 'written') {
      return written.kind === 'retry'
        ? { kind: 'retry', head: written.head, reason: written.reason }
        : { kind: 'advanced', head: written.head };
    }
    const commit = result.kind === 'published' ? applied(result.version) : notApplied();
    const context = failureContext('publish_receipt', commit, data.operationId);
    if (result.kind === 'published') {
      await emitVersionStoreAuditChecked(this.fs, {
        event: 'snapshot_version_published',
        detail: {
          dir: this.repositoryDir, operationKind: 'root_publish', version: result.version,
          operationId: data.operationId, outcome,
        },
      }, context, () => emitVersionStorePublished(this.audit, {
        dir: this.repositoryDir, operationKind: 'root_publish', version: result.version,
        operationId: data.operationId, outcome,
      }));
    } else {
      await emitVersionStoreAuditChecked(this.fs, {
        event: 'snapshot_version_publish_conflict',
        detail: {
          dir: this.repositoryDir, operationKind: 'root_publish', current: result.current,
          candidate: result.retainedCandidate, operationId: data.operationId,
        },
      }, context, () => emitVersionStorePublishConflict(this.audit, {
        dir: this.repositoryDir, operationKind: 'root_publish', current: result.current,
        candidate: result.retainedCandidate, operationId: data.operationId,
      }));
    }
    return { kind: 'done', result: this.publishResult(data) };
  }

  /** Completed root noChange is valid only for the bound expected generation and equal trees. */
  private async validateCompletedRootPublication(
    record: RootPublishRecord,
    publishedHead: string,
    diagnostics: GitDiagnosticPolicy,
  ): Promise<void> {
    const result = record.result as PublishRecordResult;
    const known = await this.inspectKnownPublication(record, publishedHead, diagnostics);
    if (result.kind === 'conflict') {
      if (known !== null) {
        throw structuredFailure(
          'record_corrupt', 'completed root publish conflict contradicts an applied attempt',
          failureContext('observe', applied(known), record.operationId,
            [`publishedHead=${publishedHead}`, `applied=${known}`, `recordedCurrent=${result.current}`]),
        );
      }
      return;
    }
    if (known !== null) {
      if (result.version !== known) {
        throw structuredFailure(
          'record_corrupt', 'completed root publish result does not name the applied attempt',
          failureContext('observe', applied(known), record.operationId,
            [`publishedHead=${publishedHead}`, `applied=${known}`, `recorded=${result.version}`]),
        );
      }
      return;
    }
    if (record.attempts.length !== 0 || result.version !== record.expected) {
      throw structuredFailure(
        'record_corrupt', 'completed root publish names an attempt that is not applied',
        failureContext('observe', unknownCommit(), record.operationId,
          [`publishedHead=${publishedHead}`, `recorded=${result.version}`]),
      );
    }
    if (!await this.publishVersionAncestor(result.version, publishedHead, record.operationId, diagnostics)) {
      throw structuredFailure(
        'record_corrupt', 'completed root noChange result is not an ancestor of the observed head',
        failureContext('observe', unknownCommit(), record.operationId,
          [`publishedHead=${publishedHead}`, `recorded=${result.version}`]),
      );
    }
    const context = failureContext('observe', applied(result.version), record.operationId);
    const trees = (await this.git(['rev-parse', `${record.expected}^{tree}`, `${record.candidate}^{tree}`], {
      failure: context, diagnostics,
    })).stdout.split('\n');
    const [expectedTree = '', candidateTree = '', extraTree] = trees;
    if (extraTree !== undefined || !SHA1_RE.test(expectedTree) || !SHA1_RE.test(candidateTree)) {
      throw structuredFailure('observation_failed', 'malformed root publication tree listing',
        withEvidence(context, trees));
    }
    if (expectedTree !== candidateTree) {
      throw structuredFailure(
        'record_corrupt', 'completed root noChange result does not match candidate tree',
        failureContext('observe', applied(result.version), record.operationId,
          [`expectedTree=${expectedTree}`, `candidateTree=${candidateTree}`]),
      );
    }
  }

  async publishRoot(input: RootPublishInput): Promise<PublishResult> {
    validateOperationId(input.operationId);
    const candidate = await this.requireCommit(input.candidate, 'candidate',
      failureContext('validate', notApplied(), input.operationId));
    const expected = await this.requireCommit(input.expected, 'expected',
      failureContext('validate', notApplied(), input.operationId));
    if (typeof input.metadata !== 'string' || input.metadata.length > MAX_METADATA_CHARS) {
      throw structuredFailure('invalid_argument', `metadata must be a string of at most ${MAX_METADATA_CHARS} chars`,
        failureContext('validate', notApplied(), input.operationId));
    }
    const operationInput: OperationInput = {
      kind: 'root_publish', operationId: input.operationId, candidate, expected,
      metadata: input.metadata, metadataSha256: sha256Hex(input.metadata),
    };
    const prepared: RootPublishRecord = {
      schema: 1, kind: 'root_publish', operationId: input.operationId, candidate, expected,
      metadataSha256: sha256Hex(input.metadata), metadata: input.metadata, status: 'prepared', attempts: [],
    };
    let operationHead = await this.journal.claim(operationInput, {
      schema: 2, kind: 'root_publish', operationId: input.operationId, input: operationInput, data: prepared,
    });
    let recordContention = 0;
    const advanced = (head: OperationHead): boolean => {
      operationHead = head;
      recordContention++;
      return recordContention >= OPERATION_RECORD_MAX_ATTEMPTS;
    };
    const finish = async (
      result: PublishRecordResult,
      observedHead: string,
      outcome?: 'recovered',
    ): Promise<'continue' | 'break' | PublishResult> => {
      const completed = await this.completeRootPublish(operationHead, result, observedHead, outcome);
      if (completed.kind === 'done') return completed.result;
      if (completed.kind === 'retry' && completed.reason === 'guard_changed') {
        operationHead = completed.head;
        return 'continue';
      }
      return advanced(completed.head) ? 'break' : 'continue';
    };

    while (recordContention < OPERATION_RECORD_MAX_ATTEMPTS) {
      const { head: publishedHead, tree: publishedTree } = await this.readPublishedHeadAndTree(
        input.operationId, this.ownedDiagnostics(),
      );
      const record = this.rootPublishData(operationHead);
      if (record.status === 'completed') {
        await this.validateCompletedRootPublication(record, publishedHead, this.ownedDiagnostics());
        return this.publishResult(record);
      }

      const known = await this.inspectKnownPublication(record, publishedHead, this.ownedDiagnostics());
      if (known !== null) {
        const finished = await finish({ kind: 'published', version: known }, publishedHead, 'recovered');
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      // save() deliberately returns baseTip for noChange. That already-published
      // identity needs no parent proof; it is still gated on the current generation.
      if (record.candidate === record.expected) {
        const finished = await finish(
          publishedHead === record.expected
            ? { kind: 'published', version: record.expected }
            : { kind: 'conflict', current: publishedHead, retainedCandidate: record.candidate },
          publishedHead,
        );
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      const context = failureContext('validate', notApplied(), input.operationId);
      const { tree: candidateTree, parents } = await this.readCommitTreeAndParents(record.candidate, context);
      if (parents.length !== 2 || parents[0] !== record.candidate || parents[1] !== record.expected) {
        const failure = structuredFailure(
          'invalid_argument', 'root publish candidate must have expected as its sole parent',
          withEvidence(context, [
            `candidate=${record.candidate}`, `expected=${record.expected}`, `parents=${parents.join(' ')}`,
          ]),
        );
        return this.failAudited(failure, 'snapshot_version_publish_failed', {
          dir: this.repositoryDir, operationKind: 'root_publish', reason: failure.message,
          operationId: input.operationId,
        }, () => emitVersionStorePublishFailed(this.audit, {
          dir: this.repositoryDir, operationKind: 'root_publish', reason: failure.message,
          operationId: input.operationId,
        }));
      }

      if (publishedHead !== record.expected) {
        const finished = await finish({
          kind: 'conflict', current: publishedHead, retainedCandidate: record.candidate,
        }, publishedHead);
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      const commitContext = failureContext('publish_commit', notApplied(), input.operationId);
      const expectedTree = publishedTree;
      if (candidateTree === expectedTree) {
        const finished = await finish({ kind: 'published', version: record.expected }, publishedHead);
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      // 发布提交：与prefix发布同构。树=候选树，父=expected，正文带发布操作身份，
      // 使history()把该版本归因到本发布操作而不是候选的保存操作。
      // 重入（崩溃后）复用已记录的attempt提交，绝不创建第二个提交；
      // 首次创建时用retainCandidate固定到引用，已存在则采用既有值。
      const priorAttempt = record.attempts[0];
      let publishCommit: string;
      if (priorAttempt !== undefined) {
        publishCommit = priorAttempt.commit;
      } else {
        const proposed = (await this.git([
          'commit-tree', candidateTree, '-p', record.expected, '-m',
          `publish root

operation-id: ${input.operationId}
metadata-sha256: ${record.metadataSha256}
`,
        ], { failure: commitContext })).stdout;
        const publishRef = `${CANDIDATE_REF_PREFIX}${sha256Hex(input.operationId)}/root-publish`;
        publishCommit = (await this.retainCandidate(
          publishRef, proposed, input.operationId, 'publish_commit',
        )).commit;
      }
      const selected: RootPublishRecord = {
        ...record, attempts: [{ commit: publishCommit, base: record.expected }],
      };
      const written = await this.replaceRootPublish(operationHead, selected);
      if (written.kind === 'retry') throw new Error('unguarded root publish attempt retry invariant');
      operationHead = written.head;
      if (written.kind === 'advanced') {
        if (advanced(operationHead)) break;
        continue;
      }

      let cas: GitResult;
      try {
        cas = await this.gitExec(['update-ref', '--stdin'], {
          stdin: guardedRefTransaction({
            ref: PUBLISHED_REF, next: publishCommit, expected: record.expected,
          }, { ref: operationRef(input.operationId), expected: operationHead.revision }),
          failure: failureContext('publish_commit', unknownCommit(), input.operationId),
          successCommit: applied(publishCommit),
        });
      } catch (error) {
        if (error instanceof VersionStoreError && error.context.commit.kind === 'applied') throw error;
        const observedHead = await this.publishedHeadAfterCasFailure(input.operationId, error);
        const latest = await this.operationHeadAfterCasFailure(operationHead, error);
        const operationAdvanced = latest.revision !== operationHead.revision;
        if (operationAdvanced && advanced(latest)) break;
        if (operationAdvanced && this.rootPublishData(latest).status === 'completed') continue;
        const appliedVersion = await this.knownPublicationAfterCasFailure(
          this.rootPublishData(latest), observedHead, error,
        );
        if (appliedVersion !== null) {
          const finished = await finish({ kind: 'published', version: appliedVersion }, observedHead, 'recovered');
          if (finished === 'continue') continue;
          if (finished === 'break') break;
          return finished;
        }
        if (operationAdvanced) continue;
        if (observedHead !== record.expected) {
          const finished = await finish({
            kind: 'conflict', current: observedHead, retainedCandidate: record.candidate,
          }, observedHead);
          if (finished === 'continue') continue;
          if (finished === 'break') break;
          return finished;
        }
        throw error;
      }

      if (cas.ok) {
        const finished = await finish({ kind: 'published', version: publishCommit }, publishCommit);
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }

      const observedHead = await this.publishedHeadAfterCasFailure(input.operationId, cas.cause);
      const latest = await this.operationHeadAfterCasFailure(operationHead, cas.cause);
      const operationAdvanced = latest.revision !== operationHead.revision;
      if (operationAdvanced && advanced(latest)) break;
      if (operationAdvanced && this.rootPublishData(latest).status === 'completed') continue;
      const appliedVersion = await this.knownPublicationAfterCasFailure(
        this.rootPublishData(latest), observedHead, cas.cause,
      );
      if (appliedVersion !== null) {
        const finished = await finish({ kind: 'published', version: appliedVersion }, observedHead, 'recovered');
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }
      if (operationAdvanced) continue;
      if (observedHead !== record.expected) {
        const finished = await finish({
          kind: 'conflict', current: observedHead, retainedCandidate: record.candidate,
        }, observedHead);
        if (finished === 'continue') continue;
        if (finished === 'break') break;
        return finished;
      }
      throw gitBackendFailure(
        `published root ref update failed without generation contention: ${cas.output.slice(0, 300)}`,
        cas,
        failureContext('publish_commit', notApplied(), input.operationId),
      );
    }

    const exhaustedHead = await this.journal.readConfirmedForAction(input.operationId);
    if (exhaustedHead === null) {
      throw structuredFailure('observation_failed', 'operation ref disappeared at root publish budget exhaustion',
        failureContext('observe', unknownCommit(), input.operationId));
    }
    operationHead = exhaustedHead;
    const publishedHead = await this.readPublishedHead(input.operationId, this.ownedDiagnostics());
    const record = this.rootPublishData(operationHead);
    if (record.status === 'completed') {
      await this.validateCompletedRootPublication(record, publishedHead, this.ownedDiagnostics());
      return this.publishResult(record);
    }
    const appliedAtExhaustion = await this.inspectKnownPublication(record, publishedHead, this.ownedDiagnostics());
    if (appliedAtExhaustion !== null) {
      throw structuredFailure(
        'backend_failure',
        'root publish is applied but its completion record could not be selected',
        failureContext('publish_receipt', applied(appliedAtExhaustion), input.operationId),
      );
    }
    await emitVersionStoreAuditChecked(this.fs, {
      event: 'snapshot_version_publish_busy',
      detail: {
        dir: this.repositoryDir, operationKind: 'root_publish', operationId: input.operationId,
        attempts: record.attempts.length,
      },
    }, failureContext('publish_commit', unknownCommit(), input.operationId), () => emitVersionStorePublishBusy(this.audit, {
      dir: this.repositoryDir, operationKind: 'root_publish', operationId: input.operationId,
      attempts: record.attempts.length,
    }));
    return { kind: 'busy', operationId: input.operationId };
  }

  // ========================================================================
  // 固定版本读取 / 导出 / 恢复事实查询（phase 1918 Step D）
  // ========================================================================

  async readPublished(): Promise<VersionId> {
    return asVersionId((await this.git(['rev-parse', '--verify', `${PUBLISHED_REF}^{commit}`], {
      failure: failureContext('observe', notApplied()),
    })).stdout);
  }

  async pathRevision(version: VersionId, prefix: string): Promise<VersionId | null> {
    const v = await this.requireCommit(version, 'version', failureContext('validate', notApplied()));
    return this.pathRevisionOf(v, validatePrefix(prefix), failureContext('observe', notApplied()));
  }

  /** 解析 `git log --format=%H%x00%cI%x00%B%x00` 输出为 {sha, committedAt, body}（body 不含 NUL） */
  private parseLogTriples(stdout: string): Array<{ sha: string; committedAt: string; body: string }> {
    const parts = stdout.split('\0');
    const triples: Array<{ sha: string; committedAt: string; body: string }> = [];
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const sha = parts[i].replace(/^\n+/, '');
      if (SHA1_RE.test(sha)) triples.push({ sha, committedAt: parts[i + 1], body: parts[i + 2] });
    }
    return triples;
  }

  async history(prefix: string): Promise<VersionHistoryEntry[]> {
    const p = validatePrefix(prefix);
    const r = await this.gitExec(['log', '--first-parent', '--format=%H%x00%cI%x00%B%x00', PUBLISHED_REF, '--', p], {
      failure: failureContext('observe', notApplied()),
    });
    if (!r.ok) {
      throw gitBackendFailure(`git log failed: ${r.output.slice(0, 300)}`, r, failureContext('observe', notApplied()));
    }
    if (r.stdout === '') return [];
    const triples = this.parseLogTriples(r.stdout);
    if (triples.length === 0) {
      throw structuredFailure(
        'observation_failed',
        'git log output malformed: no parsable entries',
        failureContext('observe', notApplied(), undefined, [`stdout=${r.stdout}`]),
      );
    }
    return triples.map(({ sha, committedAt, body }) => {
      const opLine = body.split('\n').find(l => l.startsWith('operation-id: '));
      return {
        version: asVersionId(sha),
        operationId: opLine !== undefined ? opLine.slice('operation-id: '.length) : null,
        committedAt,
      };
    });
  }

  /**
   * symlink 安全策略：拒绝绝对链接与逃逸导出根（prefix）的相对链接；
   * 根内相对链接允许并由 checkout-index 按原样物化。
   */
  private validateSymlinkTarget(entryPath: string, target: string, prefix: string): void {
    if (target.length === 0 || target.includes('\0') || path.posix.isAbsolute(target)) {
      throw structuredFailure(
        'symlink_escape',
        `symlink ${entryPath} has forbidden target: ${target}`,
        failureContext('export', notApplied(), undefined, [`entry=${entryPath}`, `target=${target}`]),
      );
    }
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(entryPath), target));
    if (resolved !== prefix && !resolved.startsWith(`${prefix}/`)) {
      throw structuredFailure(
        'symlink_escape',
        `symlink ${entryPath} escapes export root: ${target}`,
        failureContext('export', notApplied(), undefined, [`entry=${entryPath}`, `target=${target}`]),
      );
    }
  }

  async exportVersion(version: VersionId, prefix: string, destination: string): Promise<void> {
    const v = await this.requireCommit(version, 'version', failureContext('validate', notApplied()));
    const p = validatePrefix(prefix);
    if (!path.isAbsolute(destination)) {
      throw structuredFailure(
        'invalid_argument',
        `destination must be absolute: ${destination}`,
        failureContext('validate', notApplied()),
      );
    }
    const dest = path.normalize(destination);
    const realRepoDir = path.dirname(this.realGitDir);
    // 同时按原始路径与 realpath 解析两种形式校验（macOS /var → /private/var 等别名）；
    // destination 不得位于版本库目录内（含 .git 与工作树投影区）
    const rawGitDir = path.join(path.resolve(this.repositoryDir), '.git');
    const forbidden = [realRepoDir, this.realGitDir, path.resolve(this.repositoryDir), rawGitDir];
    for (const root of forbidden) {
      if (dest === root || dest.startsWith(root + path.sep)) {
        throw structuredFailure(
          'invalid_argument',
          'destination must not be inside the repository directory',
          failureContext('validate', notApplied()),
        );
      }
    }
    if (this.archive !== undefined) await this.archive.assertExportDestination(dest);

    // 枚举条目：gitlink 拒绝；symlink 按已定义安全策略校验（不默默当普通文本）
    const lst = await this.gitExec(['ls-tree', '-r', '-z', v, '--', p], {
      failure: failureContext('export', notApplied()),
    });
    if (!lst.ok) {
      throw gitBackendFailure(`git ls-tree failed: ${lst.output.slice(0, 300)}`, lst, failureContext('export', notApplied()));
    }
    const entries = lst.stdout.split('\0').filter(s => s.length > 0).map(line => {
      const m = line.match(/^(\d{6}) (\w+) ([0-9a-f]{40})\t(.*)$/);
      if (m === null) {
        throw structuredFailure(
          'observation_failed',
          `unparseable ls-tree entry: ${line.slice(0, 200)}`,
          failureContext('observe', notApplied(), undefined, [`entry=${line}`]),
        );
      }
      return { mode: m[1], oid: m[3], path: m[4] };
    });
    if (entries.length === 0) {
      throw structuredFailure(
        'not_found',
        `prefix ${p} does not exist at version ${v}`,
        failureContext('export', notApplied(), undefined, [`version=${v}`, `prefix=${p}`]),
      );
    }
    for (const entry of entries) {
      if (entry.mode === '160000') {
        const failure = structuredFailure(
          'unsupported_entry',
          `gitlink entry cannot be materialized: ${entry.path}`,
          failureContext('export', notApplied(), undefined, [`entry=${entry.path}`]),
        );
        return this.failAudited(failure, 'snapshot_version_export_failed', {
          dir: this.repositoryDir,
          reason: `gitlink entry cannot be materialized: ${entry.path}`,
          version: v,
          prefix: p,
          destination: dest,
        }, () => emitVersionStoreExportFailed(this.audit, {
          dir: this.repositoryDir, reason: `gitlink entry cannot be materialized: ${entry.path}`, version: v, prefix: p, destination: dest,
        }));
      }
      if (entry.mode === '120000') {
        const blob = await this.git(['cat-file', 'blob', entry.oid], {
          raw: true,
          failure: failureContext('export', notApplied()),
        });
        try {
          this.validateSymlinkTarget(entry.path, blob.stdout, p);
        } catch (e) {
          if (!(e instanceof VersionStoreError)) throw e;
          return this.failAudited(e, 'snapshot_version_export_failed', {
            dir: this.repositoryDir,
            reason: e.message,
            version: v,
            prefix: p,
            destination: dest,
          }, () => emitVersionStoreExportFailed(this.audit, {
            dir: this.repositoryDir, reason: (e as Error).message, version: v, prefix: p, destination: dest,
          }));
        }
      }
    }

    // 私有 index 读固定 commit 子树并 checkout（不 checkout 共享根、不写全局 index）
    const sub = (await this.git(['rev-parse', `${v}:${p}`], {
      failure: failureContext('export', notApplied()),
    })).stdout;
    let indexFile: string;
    if (this.archive === undefined) {
      await this.fs.ensureDir(path.join(STATE_DIR, 'index'));
      indexFile = path.join(
        this.realGitDir, 'version-store', 'index', `export-${sha256ShortHex(`${v}:${p}:${dest}`, 16)}.index`,
      );
    } else {
      await this.archive.scratchFs.ensureDir('index');
      indexFile = path.join(
        this.archive.scratchDir, 'index', `export-${sha256ShortHex(`${v}:${p}:${dest}`, 16)}.index`,
      );
    }
    await this.git(['read-tree', sub], { indexFile, failure: failureContext('export', notApplied()) });
    const checkout = await this.gitExec(['checkout-index', '-f', '-a', `--prefix=${dest}/`], {
      indexFile,
      failure: failureContext('export', notApplied()),
    });
    if (!checkout.ok) {
      const failure = gitBackendFailure(
        `git checkout-index failed: ${checkout.output.slice(0, 300)}`,
        checkout,
        failureContext('export', notApplied()),
      );
      return this.failAudited(failure, 'snapshot_version_export_failed', {
        dir: this.repositoryDir,
        reason: checkout.output,
        version: v,
        prefix: p,
        destination: dest,
      }, () => emitVersionStoreExportFailed(this.audit, {
        dir: this.repositoryDir, reason: checkout.output, version: v, prefix: p, destination: dest,
      }));
    }
    await emitVersionStoreAuditChecked(this.diagnosticFs(), {
      event: 'snapshot_version_exported',
      detail: { dir: this.repositoryDir, version: v, prefix: p, destination: dest },
    }, failureContext('export', notApplied()), () => {
      emitVersionStoreExported(this.audit, { dir: this.repositoryDir, version: v, prefix: p, destination: dest });
    });
  }

  /**
   * Phase 1921 Step C：列出固定版本顶层目录名（排序确定）。调用方从 published
   * tree 派生索引，不把外部缓存/投影当权威。只读固定 commit；顶层普通文件与
   * gitlink 不是 prefix。
   */
  async listPrefixes(version: VersionId): Promise<string[]> {
    const v = await this.requireCommit(version, 'version', failureContext('validate', notApplied()));
    const lst = await this.gitExec(['ls-tree', '-z', v], {
      raw: true,
      failure: failureContext('observe', notApplied()),
    });
    if (!lst.ok) {
      throw gitBackendFailure(`git ls-tree failed: ${lst.output.slice(0, 300)}`, lst, failureContext('observe', notApplied()));
    }
    const names: string[] = [];
    for (const line of lst.stdout.split('\0').filter((s) => s.length > 0)) {
      const m = line.match(/^(\d{6}) (\w+) ([0-9a-f]{40})\t(.*)$/);
      if (m === null) {
        throw structuredFailure(
          'observation_failed',
          `unparseable ls-tree entry: ${line.slice(0, 200)}`,
          failureContext('observe', notApplied(), undefined, [`entry=${line}`]),
        );
      }
      if (m[2] !== 'tree') continue; // 顶层文件/gitlink 不是 prefix
      names.push(m[4]);
    }
    return names.sort((a, b) => a.localeCompare(b));
  }

  async inspectOperation(operationId: string): Promise<OperationInspection> {
    validateOperationId(operationId);
    const diagnostics = { kind: 'readonly' } as const;
    const useArchiveRecords = this.archive !== undefined && this.archive.storageFormat !== 3;
    const head = useArchiveRecords ? null : await this.journal.readForInspection(operationId);
    const record = useArchiveRecords
      ? this.archive?.operations.get(operationId)
      : head?.record;
    if (record === undefined) return { kind: 'unknown', operationId };
    if (record.kind === 'begin') {
      if (record.state === 'planned') {
        throw structuredFailure('observation_failed', 'begin operation is planned but has no ready workspace',
          failureContext('observe', notApplied(), operationId,
            [`state=planned`, `workspaceId=${record.workspaceId}`, `path=${record.path}`,
              ...(head === null ? [] : [`revision=${head.revision}`])]));
      }
      const workspace = await this.assertWorkspaceRecord(record.data, record.data.workspaceId,
        failureContext('observe', unknownCommit(), operationId), false);
      return {
        kind: 'workspace', operationId, workspaceId: workspace.workspaceId,
        path: workspace.path, base: asVersionId(workspace.base),
      };
    }
    if (record.kind === 'save') {
      if (record.data.status === 'completed') {
        return {
          kind: 'save', operationId, status: 'completed', workspaceId: record.data.workspaceId,
          version: asVersionId(record.data.version as string),
        };
      }
      if (saveRecordStage(record.data) === 'candidate' && record.data.candidate !== undefined) {
        const workspace = await this.loadWorkspaceRecord(
          record.data.workspaceId,
          failureContext('observe', unknownCommit(), operationId),
          false,
        );
        const tip = (await this.git(['rev-parse', '--verify', `${workspace.branch}^{commit}`], {
          failure: failureContext('observe', unknownCommit(), operationId), diagnostics,
        })).stdout;
        if (await this.saveCandidateApplied(record.data.candidate, tip, operationId, diagnostics)) {
          // Read-only reconciliation: later saves may have advanced the branch,
          // so ancestry rather than tip equality proves the candidate was applied.
          return {
            kind: 'save', operationId, status: 'completed', workspaceId: record.data.workspaceId,
            version: asVersionId(record.data.candidate),
          };
        }
      }
      return {
        kind: 'save', operationId, status: 'prepared', workspaceId: record.data.workspaceId, version: null,
      };
    }
    const publishedHead = await this.readPublishedHead(operationId, diagnostics);
    if (record.kind === 'publish') {
      if (record.data.status === 'completed') {
        await this.validateCompletedPublication(record.data, publishedHead, diagnostics);
      } else {
        const known = await this.inspectKnownPublication(record.data, publishedHead, diagnostics);
        if (known !== null) {
          // Read-only recovery: expose the Git fact without requiring a receipt write.
          return {
            kind: 'publish', operationId, status: 'completed',
            result: { kind: 'published', version: known }, metadata: record.input.metadata,
          };
        }
      }
      return {
        kind: 'publish', operationId, status: record.data.status,
        result: record.data.status === 'completed' ? this.publishResult(record.data) : undefined,
        metadata: record.input.metadata,
      };
    }
    if (record.data.status === 'completed') {
      await this.validateCompletedRootPublication(record.data, publishedHead, diagnostics);
    } else {
      const known = await this.inspectKnownPublication(record.data, publishedHead, diagnostics);
      if (known !== null) {
        return {
          kind: 'root_publish', operationId, status: 'completed',
          result: { kind: 'published', version: known }, metadata: record.input.metadata,
        };
      }
    }
    return {
      kind: 'root_publish', operationId, status: record.data.status,
      result: record.data.status === 'completed' ? this.publishResult(record.data) : undefined,
      metadata: record.input.metadata,
    };
  }
}

/**
 * 独立失败协议：typed VersionStoreError 同时携带 kind、原 cause、阶段与提交事实；
 * spawn/signal/timeout 是 backend_failure，绝不作为普通 CAS 竞争，也绝不清理
 * .git / 工作区 / 操作记录。
 */
export async function createVersionStore(options: VersionStoreOptions): Promise<VersionStore> {
  const lib = resolveLibrary(options);
  return createGitVersionStore({
    repositoryDir: lib.repositoryDir,
    workspaceParent: lib.workspaceParent,
    fs: lib.fs,
    audit: options.audit,
    openMode: options.openMode,
  }, defaultExec);
}

/** 模块内部测试缝：执行依赖在构造时固定，实例创建后不可切换。不得从公共 barrel 导出。 */
export async function createGitVersionStore(
  options: ResolvedVersionStoreOptions,
  execute: typeof defaultExec,
): Promise<VersionStore> {
  const store = new GitVersionStore(options, execute);
  await store.open();
  return store;
}

/** Internal archive seam. The returned facade intentionally has no writable methods at runtime. */
export async function openGitVersionStoreArchive(
  options: ArchiveOptions,
  scratchFs: FileSystem,
  execute: typeof defaultExec,
  assertExportDestination: (destination: string) => Promise<void>,
): Promise<VersionStoreArchive> {
  const opened = await observeGitVersionRepositoryForArchive({
    repositoryDir: options.repositoryDir,
    originalRepositoryDir: options.originalRepositoryDir,
    fs: options.fs,
  }, execute, { kind: 'audit-only', audit: options.audit });
  const store = new GitVersionStore({
    repositoryDir: options.repositoryDir,
    workspaceParent: options.scratchDir,
    fs: options.fs,
    audit: options.audit,
    openMode: 'existing',
  }, execute);
  await store.openArchive(options, opened, scratchFs, assertExportDestination);
  return {
    readPublished: () => store.readPublished(),
    pathRevision: (version, prefix) => store.pathRevision(version, prefix),
    listPrefixes: version => store.listPrefixes(version),
    history: prefix => store.history(prefix),
    exportVersion: (version, prefix, destination) => store.exportVersion(version, prefix, destination),
    inspectOperation: operationId => store.inspectOperation(operationId),
  };
}
