/**
 * @module L2c.SkillSystem.InstallationProtocol
 * L2 SkillSystem 安装协议实现（Phase 2304 Step C，从 CLI skill.ts 原样搬迁）。
 *
 * 模块私有：install intent / source manifest / source snapshot / publish
 * marker / commit proof / claim holder / 逐目标恢复判读。除 owner 内部
 * installation-service 外不得从 barrel 暴露；CLI 只经 SkillInstallations
 * 公开能力调用。
 *
 * 历史磁盘布局与 schema 1–4 保持兼容；本文件不写新 schema、不主动迁移/删除
 * 旧位置遗留物。
 */

import * as path from 'path';
import { formatErr, newShortUuid, sha256Hex } from '../node-utils/index.js';
import {
  captureCurrentProcessRef,
  decodeProcessRef,
  inspectProcessRef,
  type ProcessRefCapture,
  type ProcessRefDecode,
  type ProcessRefObservation,
} from '../process-exec/index.js';
import { copyDirectoryConfirmed, isFileNotFound, type AtomicWriteResult, type FileSystem } from '../fs/index.js';
import type { AuditLog } from '../audit/index.js';
import { SkillVersionError, type SkillVersions } from './version-types.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import { SKILL_COMMIT_PROOF, SKILL_PUBLISH_MARKER, SKILL_SOURCE_SNAPSHOT_PREFIX } from './skill-paths.js';
import {
  SkillInstallationError,
  type SkillInstallationDiagnostic,
  type SkillInstallationErrorKind,
  type SkillInstallationTarget,
} from './installation-types.js';

/* ---------- Phase 1911 Step G: durable install intent ---------- */

export interface SkillSourceManifestEntry {
  path: string;
  size: number;
  sha256: string;
}

interface SkillInstallHolder {
  version: 1;
  capture: ProcessRefCapture;
}

interface SkillInstallHolderObservation {
  raw: unknown;
  capture?: ProcessRefCapture;
  decoded?: ProcessRefDecode;
  observed?: ProcessRefObservation;
  decision: 'retain' | 'takeover';
}

export interface SkillInstallIntent {
  // schema 2（Phase 1916 Step C）：+ id（稳定 install 身份，marker 占有证据）、
  // targets[].preState（崩溃前目标先态）、committing 状态与 commitBranch。
  // schema 3（Phase 1919 Step F）：+ sourceVersion（池来源安装 begin 选定的
  // dispatch 已发布 commit）——来源 pinning 先于第一次复制持久化；恢复只按该
  // commit 重建/核验快照，绝不回读 live。manifest 为空的 schema-3 intent =
  // 「claim 已持久化、来源导出未登记」窗口，恢复时重导出补齐。
  // schema 4（Phase 1929 Step D）：本地安装的 user 目标 = Motion 自有 skills；
  // schema<4 的 user 目标是旧布局（workspace/skills）中断事务，新代码在 holder
  // 接管前零改写拒绝。
  schema_version: 1 | 2 | 3 | 4;
  token: string;
  /** 稳定 install 身份：holder 接管不 rewrite，写入 target marker 作占有证据。 */
  id: string;
  skillName: string;
  source: string;
  /** Phase 1919 Step F：安装 begin 选定的来源 commit（仅 schema 3 / 池来源）。 */
  sourceVersion?: string;
  /** Legacy display/mixed-version field; new identity decisions use holder only. */
  pid: number;
  process_start_time?: string;
  /** Phase 2136: independent envelope; malformed new data never falls back to PID. */
  holder?: SkillInstallHolder;
  /** The preceding holder observation is persisted before takeover proceeds. */
  holder_observation?: SkillInstallHolderObservation;
  startedAt: string;
  manifest: SkillSourceManifestEntry[];
  /** Phase 1915 Step C：source snapshot 目录名（claim 同级隐藏目录）。 */
  sourceSnapshot?: string;
  targets: {
    id: string;
    state: 'pending' | 'publishing' | 'committing' | 'published';
    /** 崩溃前观察到的目标先态：'absent' 或既有目标内容 hash。 */
    preState?: 'absent' | { contentHash: string };
    /** committing 时记录提交分支（absent=marker 删除 / existing=staging swap）。 */
    commitBranch?: 'absent' | 'existing';
  }[];
}

/** post-commit 身份证据内容（SKILL_COMMIT_PROOF）。 */
interface SkillCommitProof {
  installId?: string;
  manifestHash?: string;
  branch?: string;
  committedAt?: string;
}

export interface InstallProtocolContext {
  readonly name: string;
  readonly requestId?: string;
  readonly operationId?: string;
  readonly sourceVersion?: string;
  readonly targets: readonly SkillInstallationTarget[];
  readonly diagnostics: SkillInstallationDiagnostic[];
  readonly audit?: AuditLog;
}

/**
 * 安装业务审计事实（F）：payload 用 JSON 字符串保留完整结构；scope 的
 * request_id/operation_id 作关联列。审计写失败只记录 audit_emit 诊断，不递归
 * 重写同一 sink、不覆盖业务事实。
 */
export function emitInstallEvent(
  ctx: InstallProtocolContext,
  event: string,
  payload: Record<string, unknown>,
): boolean {
  if (ctx.audit === undefined) return true;
  try {
    const cols = [`request_id=${ctx.requestId ?? 'unknown'}`];
    if (ctx.operationId !== undefined) cols.push(`operation_id=${ctx.operationId}`);
    cols.push(`payload=${JSON.stringify(payload)}`);
    ctx.audit.write(event, ...cols);
    return true;
  } catch (error) {
    ctx.diagnostics.push({ stage: 'audit_emit', path: event, error });
    return false;
  }
}

/** Error → 保留 name/message/stack/code + formatErr（含 cause 链限制）。 */
function projectError(error: unknown): unknown {
  if (error instanceof Error) {
    const e = error as NodeJS.ErrnoException;
    return {
      name: e.name,
      message: e.message,
      code: e.code,
      stack: e.stack,
      formatted: formatErr(e),
    };
  }
  if (typeof error === 'object' && error !== null && 'kind' in error) {
    const record = error as { kind?: unknown; error?: unknown };
    return { kind: record.kind, error: projectError(record.error) };
  }
  return { formatted: formatErr(error) };
}

/** 诊断列表的结构化审计投影；不截断 stage/path/attempt。 */
export function projectInstallationDiagnostics(
  diagnostics: readonly SkillInstallationDiagnostic[],
): unknown[] {
  return diagnostics.map((d) => ({
    stage: d.stage,
    ...(d.attempt !== undefined ? { attempt: d.attempt } : {}),
    ...(d.path !== undefined ? { path: d.path } : {}),
    error: projectError(d.error),
  }));
}

/** owner 内部统一的类型化失败构造（message 保留原用户可见解释）。 */
export function installationError(
  ctx: InstallProtocolContext,
  kind: SkillInstallationErrorKind,
  message: string,
  options?: {
    cause?: unknown;
    evidence?: readonly string[];
    diagnostics?: readonly SkillInstallationDiagnostic[];
    targets?: readonly SkillInstallationTarget[];
  },
): SkillInstallationError {
  return new SkillInstallationError(kind, message, {
    name: ctx.name,
    operationId: ctx.operationId,
    sourceVersion: ctx.sourceVersion,
    targets: options?.targets ?? ctx.targets,
    evidence: options?.evidence ?? [],
    diagnostics: options?.diagnostics ?? ctx.diagnostics,
  }, options?.cause !== undefined ? { cause: options.cause } : undefined);
}

/** 只有明确缺席（FileNotFoundError / ENOENT / ENOTDIR）才是 absent；其它 I/O 为 unknown。 */
function isAbsentError(err: unknown): boolean {
  if (isFileNotFound(err)) return true;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * 安装协议写确认（E）：只有 durable 才允许推进。non-durable 表示字节已可见但
 * 耐久未确认——不得当作「尚未写入」重试覆盖，也不删除已可见记录。
 */
function requireDurableInstallWrite(
  result: AtomicWriteResult,
  location: string,
  ctx: InstallProtocolContext,
  targets?: readonly SkillInstallationTarget[],
): void {
  if (result.kind === 'durable') return;
  throw installationError(
    ctx,
    'persistence_unconfirmed',
    `Skill install record durability is unconfirmed: ${location}`,
    {
      cause: result.error,
      evidence: [location],
      targets,
      diagnostics: [...ctx.diagnostics, { stage: 'record_write', path: location, error: result }],
    },
  );
}

/**
 * 执行一次安装协议写并确认耐久；同步 throw 归 io_failed，non-durable 归
 * persistence_unconfirmed（两种失败分别保留原始原因）。
 */
function persistInstallRecord(
  write: () => AtomicWriteResult,
  location: string,
  ctx: InstallProtocolContext,
  targets?: readonly SkillInstallationTarget[],
): void {
  let result: AtomicWriteResult;
  try {
    result = write();
  } catch (err) {
    throw installationError(
      ctx,
      'io_failed',
      `Skill install record could not be written: ${location} (${formatErr(err)})`,
      { cause: err, evidence: [location], targets },
    );
  }
  requireDurableInstallWrite(result, location, ctx, targets);
}

/** 目标事实：published/pending 之外的崩溃中间态按 unknown（未确认）呈现。 */
export function intentTargetViews(
  intent: SkillInstallIntent,
  targets: readonly RunSkillInstallTarget[],
  unknownTargetId?: string,
): SkillInstallationTarget[] {
  return targets.map((t) => {
    const recorded = intent.targets.find((x) => resolveTargetRef(intent, targets, x.id) === t);
    const raw = recorded?.state;
    const forcedUnknown = unknownTargetId !== undefined
      && (t.id === unknownTargetId || recorded?.id === unknownTargetId);
    const state: SkillInstallationTarget['state'] = forcedUnknown
      ? 'unknown'
      : raw === 'published'
        ? 'published'
        : raw === undefined || raw === 'pending' ? 'pending' : 'unknown';
    return {
      kind: t.kind,
      directory: t.absPath,
      state,
    };
  });
}

/** 源快照 manifest（路径+大小+内容 hash，排序确定）。 */
function computeSkillSourceManifest(sourceFs: FileSystem): SkillSourceManifestEntry[] {
  return sourceFs
    .listSync('.', { recursive: true })
    .filter((e) => e.isFile)
    // post-commit 身份证据（SKILL_COMMIT_PROOF，仅根级）是协议工件非 payload
    .filter((e) => e.path !== SKILL_COMMIT_PROOF)
    .map((e) => ({ path: e.path, size: e.size, sha256: sha256Hex(sourceFs.readSync(e.path)) }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** 剥掉复制结果根级的 post-commit 证据（协议工件，绝不随发布落位）。 */
async function stripCommitProof(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  dirAbs: string,
  ctx: InstallProtocolContext,
): Promise<void> {
  const dirFs = deps.fsFactory(dirAbs);
  await dirFs.delete(SKILL_COMMIT_PROOF).catch((err: unknown) => {
    if (isFileNotFound(err) || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return;
    throw installationError(
      ctx,
      'io_failed',
      `Skill install evidence cleanup failed at ${dirAbs}/${SKILL_COMMIT_PROOF}`,
      { cause: err, evidence: [dirAbs] },
    );
  });
}

/* ---------- Phase 1915 Step C: stable source snapshot ---------- */

/** source 快照物化的有界重试次数（source 持续变化 → fail-closed）。 */
const SOURCE_SNAPSHOT_MAX_ATTEMPTS = 3;

/**
 * source 根发布态 marker 的三态探测：present=source 发布未提交；
 * absent=可复制；unknown=未知 I/O（不当缺席）。
 */
export type MarkerObservation =
  | { kind: 'present' }
  | { kind: 'absent' }
  | { kind: 'unknown'; error: unknown };

export function probeSourcePublishMarker(sourceFs: FileSystem): MarkerObservation {
  try {
    sourceFs.statSync(SKILL_PUBLISH_MARKER);
    return { kind: 'present' };
  } catch (err) {
    if (isFileNotFound(err)) return { kind: 'absent' };
    if ((err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return { kind: 'absent' };
    return { kind: 'unknown', error: err };
  }
}

/**
 * 把可变 source materialize 成本次安装独占的不可变快照目录。
 * marker 在/未知 → 有界重试或 fail-closed；复制后复核快照与 live 一致。
 */
async function materializeSourceSnapshot(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  srcAbs: string,
  snapshotAbs: string,
  expectedManifest: SkillSourceManifestEntry[] | null,
  ctx: InstallProtocolContext,
): Promise<SkillSourceManifestEntry[]> {
  const parentFs = deps.fsFactory(path.dirname(snapshotAbs));
  const snapBase = path.basename(snapshotAbs);
  const sourceFs = deps.fsFactory(srcAbs);
  try {
    await parentFs.ensureDir('.');
  } catch (err) {
    throw installationError(
      ctx,
      'io_failed',
      `Skill source snapshot parent "${path.dirname(snapshotAbs)}" is not writable (${formatErr(err)})`,
      { cause: err, evidence: [path.dirname(snapshotAbs)] },
    );
  }
  let lastFailure: 'mid_publish' | 'unstable' = 'unstable';
  for (let attempt = 1; attempt <= SOURCE_SNAPSHOT_MAX_ATTEMPTS; attempt++) {
    try {
      await parentFs.removeDir(snapBase);
    } catch (err) {
      if (!isAbsentError(err)) {
        // 残留未清干净：不得向同一目录继续复制（会混入旧内容）。
        throw installationError(
          ctx,
          'io_failed',
          `Skill source snapshot "${snapshotAbs}" could not be cleared before retry ` +
          `(${formatErr(err)}); residual directory preserved, not reused`,
          {
            cause: err,
            evidence: [snapBase],
            diagnostics: [...ctx.diagnostics, { stage: 'snapshot_stale_cleanup', path: snapBase, error: err }],
          },
        );
      }
    }
    const preMarker = probeSourcePublishMarker(sourceFs);
    if (preMarker.kind === 'unknown') {
      throw installationError(
        ctx,
        'io_failed',
        `Skill source "${srcAbs}" publish state is unreadable (${SKILL_PUBLISH_MARKER} probe failed); ` +
        `fail-closed — inspect the source before retrying`,
        { cause: preMarker.error, evidence: [srcAbs] },
      );
    }
    if (preMarker.kind === 'present') {
      lastFailure = 'mid_publish';
      ctx.diagnostics.push({ stage: 'source_snapshot_mid_publish', attempt, path: srcAbs, error: 'publish marker present' });
      continue;
    }
    try {
      await copyDirectoryConfirmed(deps, srcAbs, snapshotAbs);
      await stripCommitProof(deps, snapshotAbs, ctx);
    } catch (err) {
      if (err instanceof SkillInstallationError) throw err;
      ctx.diagnostics.push({ stage: 'source_snapshot_copy', attempt, path: srcAbs, error: err });
      lastFailure = 'unstable';
      continue;
    }
    const snapFs = deps.fsFactory(snapshotAbs);
    let snapManifest: SkillSourceManifestEntry[];
    try {
      snapManifest = computeSkillSourceManifest(snapFs);
    } catch (err) {
      ctx.diagnostics.push({ stage: 'source_snapshot_manifest', attempt, path: snapshotAbs, error: err });
      lastFailure = 'unstable';
      continue;
    }
    if (snapManifest.some((e) => e.path === SKILL_PUBLISH_MARKER)) {
      lastFailure = 'mid_publish';
      ctx.diagnostics.push({ stage: 'source_snapshot_mid_publish', attempt, path: snapshotAbs, error: 'marker copied into snapshot' });
      continue;
    }
    const postMarker = probeSourcePublishMarker(sourceFs);
    if (postMarker.kind === 'unknown') {
      throw installationError(
        ctx,
        'io_failed',
        `Skill source "${srcAbs}" publish state is unreadable (${SKILL_PUBLISH_MARKER} probe failed); ` +
        `fail-closed — inspect the source before retrying`,
        { cause: postMarker.error, evidence: [srcAbs] },
      );
    }
    if (postMarker.kind === 'present') {
      lastFailure = 'mid_publish';
      ctx.diagnostics.push({ stage: 'source_snapshot_mid_publish', attempt, path: srcAbs, error: 'publish marker present after copy' });
      continue;
    }
    let liveAfter: SkillSourceManifestEntry[];
    try {
      liveAfter = computeSkillSourceManifest(sourceFs);
    } catch (err) {
      ctx.diagnostics.push({ stage: 'source_snapshot_live_manifest', attempt, path: srcAbs, error: err });
      lastFailure = 'unstable';
      continue;
    }
    if (JSON.stringify(snapManifest) !== JSON.stringify(liveAfter)) {
      lastFailure = 'unstable';
      ctx.diagnostics.push({ stage: 'source_snapshot_unstable', attempt, path: srcAbs, error: 'live manifest changed during snapshot' });
      continue;
    }
    if (expectedManifest !== null &&
        JSON.stringify(snapManifest) !== JSON.stringify(expectedManifest)) {
      throw installationError(
        ctx,
        'conflict',
        `Skill source "${srcAbs}" no longer matches the interrupted install payload; ` +
        `evidence preserved, inspect and remove the claim to retry`,
        { evidence: [srcAbs, snapshotAbs] },
      );
    }
    return snapManifest;
  }
  await parentFs.removeDir(snapBase).catch((err: unknown) => {
    // silent: recorded in installation diagnostics for the caller/owner audit.
    ctx.diagnostics.push({ stage: 'snapshot_failed_cleanup', path: snapBase, error: err });
  });
  if (lastFailure === 'mid_publish') {
    throw installationError(
      ctx,
      'source_publishing',
      `Skill source "${srcAbs}" is still mid-publish (${SKILL_PUBLISH_MARKER} present after ` +
      `${SOURCE_SNAPSHOT_MAX_ATTEMPTS} attempts); retry after the source publish completes`,
      { evidence: [srcAbs] },
    );
  }
  throw installationError(
    ctx,
    'source_unstable',
    `Skill source "${srcAbs}" kept changing while taking a consistent snapshot ` +
    `(${SOURCE_SNAPSHOT_MAX_ATTEMPTS} attempts); retry the install`,
    { evidence: [srcAbs] },
  );
}

/**
 * 清扫同名 skill 的陈旧 source snapshot；失败可观察（diagnostics），下一次同名
 * 安装 sweep 可安全重试。
 */
function sweepStaleSourceSnapshots(
  claimFs: FileSystem,
  claimDirRel: string,
  skillName: string,
  keepName: string | undefined,
  diagnostics: SkillInstallationDiagnostic[],
): void {
  const prefix = `${SKILL_SOURCE_SNAPSHOT_PREFIX}${skillName}-`;
  let entries: { name: string; isDirectory: boolean }[];
  try {
    entries = claimFs.listSync(claimDirRel, { includeDirs: true });
  } catch (err) {
    diagnostics.push({ stage: 'snapshot_sweep_list', path: claimDirRel, error: err });
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory || !e.name.startsWith(prefix)) continue;
    if (keepName !== undefined && e.name === keepName) continue;
    try {
      claimFs.removeDirSync(`${claimDirRel}/${e.name}`);
    } catch (err) {
      // silent: recorded in installation diagnostics for the caller/owner audit.
      diagnostics.push({ stage: 'snapshot_sweep_remove', path: e.name, error: err });
    }
  }
}

/**
 * 目标是否已存在：只有明确 not-found/ENOTDIR 才是 absent；未知 I/O 不能当缺席
 * （否则会向不可读的既有目标写入/覆盖）。失败保留 staging 证据并 typed 上抛。
 */
async function observeTargetPresence(
  parentFs: FileSystem,
  base: string,
  destAbs: string,
  ctx: InstallProtocolContext,
): Promise<boolean> {
  try {
    await parentFs.stat(base);
    return true;
  } catch (err) {
    if (isAbsentError(err)) return false;
    throw installationError(
      ctx,
      'io_failed',
      `Skill target "${destAbs}" state is unreadable (${formatErr(err)}); conflict — not overwritten`,
      { cause: err, evidence: [destAbs] },
    );
  }
}

/**
 * 旧版让位后再次探测：present=外部重建；明确 absent=可落位；未知 I/O=保留旧版
 * 与暂存、绝不继续覆盖。
 */
async function observeTargetPresenceAfterYield(
  parentFs: FileSystem,
  base: string,
  destAbs: string,
  parent: string,
  trashName: string,
  stageName: string,
  ctx: InstallProtocolContext,
): Promise<boolean> {
  try {
    await parentFs.stat(base);
    return true;
  } catch (err) {
    if (isAbsentError(err)) return false;
    const diagnostics: SkillInstallationDiagnostic[] = [
      ...ctx.diagnostics,
      { stage: 'target_probe', path: destAbs, error: err },
    ];
    await parentFs.moveDir(trashName, base).catch((restoreErr: unknown) => {
      // silent: recorded in installation diagnostics for the caller/owner audit.
      diagnostics.push({ stage: 'restore', path: path.join(parent, trashName), error: restoreErr });
    });
    throw installationError(
      ctx,
      'io_failed',
      `Skill target "${destAbs}" state is unreadable after the previous version moved aside ` +
      `(${formatErr(err)}); old version restored where possible, staging/trash evidence preserved`,
      {
        cause: err,
        evidence: [destAbs, path.join(parent, trashName), path.join(parent, stageName)],
        diagnostics,
      },
    );
  }
}

/**
 * 单目标目录发布：absent 目标占位+marker+逐文件 no-replace 落位，sweep 通过后
 * 删 marker=提交；existing 目标旧版让位+staging 落位+身份核验。任何中途失败
 * 保留 staging/trash 证据。
 */
async function publishSkillDirSwap(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  srcAbs: string,
  destAbs: string,
  manifest: SkillSourceManifestEntry[],
  identity: {
    originSourceAbs?: string;
    installId: string;
    beforeCommit?: (branch: 'absent' | 'existing') => void;
  },
  ctx: InstallProtocolContext,
): Promise<void> {
  const parent = path.dirname(destAbs);
  const base = path.basename(destAbs);
  const parentFs = deps.fsFactory(parent);
  await parentFs.ensureDir('.');
  const stageName = `.skill-staging-${newShortUuid()}`;
  const trashName = `.skill-trash-${newShortUuid()}`;
  await copyDirectoryConfirmed(deps, srcAbs, path.join(parent, stageName));
  await stripCommitProof(deps, path.join(parent, stageName), ctx);

  const targetAlreadyPresent = await observeTargetPresence(parentFs, base, destAbs, ctx);
  if (!targetAlreadyPresent) {
    try {
      parentFs.mkdirExclusiveSync(base);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        await parentFs.removeDir(stageName).catch((cleanupErr: unknown) => {
          // silent: recorded in installation diagnostics for the caller/owner audit.
          ctx.diagnostics.push({ stage: 'staging_cleanup', path: stageName, error: cleanupErr });
        });
        throw installationError(
          ctx,
          'conflict',
          `Skill target "${destAbs}" appeared concurrently; conflict — not overwritten`,
          { evidence: [destAbs], cause: err },
        );
      }
      throw err;
    }
    const markerRel = `${base}/${SKILL_PUBLISH_MARKER}`;
    persistInstallRecord(() => parentFs.writeAtomicSync(markerRel, JSON.stringify({
      source: identity.originSourceAbs ?? srcAbs,
      manifestHash: sha256Hex(JSON.stringify(manifest)),
      installId: identity.installId,
      startedAt: new Date().toISOString(),
    }, null, 2)), markerRel, ctx);
    for (const entry of manifest) {
      const destRel = `${base}/${entry.path}`;
      try {
        parentFs.linkExclusiveSync(`${stageName}/${entry.path}`, destRel);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
        let destContent: string | null;
        try {
          destContent = await parentFs.read(destRel);
        } catch (readErr) {
          if (isAbsentError(readErr)) destContent = null;
          else {
            throw installationError(
              ctx,
              'io_failed',
              `Skill target "${destAbs}" file "${entry.path}" is unreadable (${formatErr(readErr)}); ` +
              `conflict — evidence preserved, not overwritten`,
              { cause: readErr, evidence: [destRel] },
            );
          }
        }
        if (destContent === null || sha256Hex(destContent) !== entry.sha256) {
          throw installationError(
            ctx,
            'conflict',
            `Skill target "${destAbs}" file "${entry.path}" exists with different bytes; ` +
            `conflict — evidence preserved, not overwritten`,
            { evidence: [destRel] },
          );
        }
      }
    }
    const expected = new Set([...manifest.map((e) => `${base}/${e.path}`), markerRel]);
    const extra = parentFs
      .listSync(base, { recursive: true })
      .filter((e) => e.isFile)
      .map((e) => e.path)
      .filter((p) => !expected.has(p));
    if (extra.length > 0) {
      throw installationError(
        ctx,
        'conflict',
        `Skill target "${destAbs}" was modified during install (unexpected: ${extra.join(', ')}); ` +
        `conflict — evidence preserved`,
        { evidence: [destAbs] },
      );
    }
    const proofRel = `${base}/${SKILL_COMMIT_PROOF}`;
    persistInstallRecord(() => parentFs.writeAtomicSync(proofRel, JSON.stringify({
      installId: identity.installId,
      manifestHash: sha256Hex(JSON.stringify(manifest)),
      branch: 'absent',
      committedAt: new Date().toISOString(),
    }, null, 2)), proofRel, ctx);
    identity.beforeCommit?.('absent');
    parentFs.deleteSync(markerRel);
    await parentFs.removeDir(stageName).catch((cleanupErr: unknown) => {
      // silent: recorded in installation diagnostics for the caller/owner audit.
      ctx.diagnostics.push({ stage: 'staging_cleanup', path: stageName, error: cleanupErr });
    });
    return;
  }

  identity.beforeCommit?.('existing');
  await parentFs.moveDir(base, trashName);
  const recreated = await observeTargetPresenceAfterYield(parentFs, base, destAbs, parent, trashName, stageName, ctx);
  if (recreated) {
    const diagnostics = [...ctx.diagnostics];
    await parentFs.moveDir(trashName, base).catch((restoreErr: unknown) => {
      // silent: recorded in installation diagnostics for the caller/owner audit.
      diagnostics.push({ stage: 'restore_previous_target', path: trashName, error: restoreErr });
    });
    throw installationError(
      ctx,
      'conflict',
      `Skill target "${destAbs}" was recreated externally during update; ` +
      `conflict — previous version restored where possible, evidence preserved`,
      { evidence: [destAbs, path.join(parent, trashName), path.join(parent, stageName)], diagnostics },
    );
  }
  try {
    await parentFs.moveDir(stageName, base);
  } catch (primary) {
    const diagnostics: SkillInstallationDiagnostic[] = [
      ...ctx.diagnostics,
      { stage: 'publish', path: destAbs, error: primary },
    ];
    await parentFs.moveDir(trashName, base).catch((rollback: unknown) => {
      // silent: recorded in installation diagnostics for the caller/owner audit.
      diagnostics.push({ stage: 'restore', path: path.join(parent, trashName), error: rollback });
    });
    throw installationError(
      ctx,
      'io_failed',
      `Skill target "${destAbs}" publication did not complete (${formatErr(primary)}); ` +
      `previous version restored where possible, evidence preserved`,
      {
        cause: primary,
        evidence: [destAbs, path.join(parent, trashName), path.join(parent, stageName)],
        diagnostics,
      },
    );
  }
  const probe = manifest.find((e) => e.path === 'SKILL.md') ?? manifest[0];
  let probeContent: string | null;
  try {
    probeContent = await parentFs.read(`${base}/${probe.path}`);
  } catch (err) {
    if (isAbsentError(err)) probeContent = null;
    else {
      throw installationError(
        ctx,
        'io_failed',
        `Skill target "${destAbs}" post-publish identity could not be read (${formatErr(err)}); ` +
        `evidence preserved (old version trash: ${path.join(parent, trashName)})`,
        { cause: err, evidence: [destAbs, path.join(parent, trashName)] },
      );
    }
  }
  if (probeContent === null || sha256Hex(probeContent) !== probe.sha256) {
    throw installationError(
      ctx,
      'conflict',
      `Skill target "${destAbs}" post-publish identity check failed; ` +
      `conflict — evidence preserved (old version trash: ${path.join(parent, trashName)})`,
      { evidence: [destAbs, path.join(parent, trashName)] },
    );
  }
  await parentFs.removeDir(trashName).catch((cleanupErr: unknown) => {
    // silent: recorded in installation diagnostics for the caller/owner audit.
    ctx.diagnostics.push({ stage: 'trash_cleanup', path: trashName, error: cleanupErr });
  });
}

/* ---------- Phase 1916 Step C: recovery target identity ---------- */

/** 目标目录内容 hash（与 source manifest 同构造）。 */
function targetContentHash(targetFs: FileSystem): string {
  return sha256Hex(JSON.stringify(computeSkillSourceManifest(targetFs)));
}

/** 类型化读取目标 marker；缺席 → null，不可解析/未知 I/O 原样用于判读。 */
function readSkillPublishMarker(
  parentFs: FileSystem,
  markerRel: string,
  ctx: InstallProtocolContext,
): { installId?: string; manifestHash?: string } | null {
  let raw: string;
  try {
    raw = parentFs.readSync(markerRel);
  } catch (err) {
    if (isFileNotFound(err)) return null;
    if ((err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return null;
    throw err;
  }
  try {
    return JSON.parse(raw) as { installId?: string; manifestHash?: string };
  } catch (err) {
    throw installationError(
      ctx,
      'conflict',
      `Skill publish marker ${markerRel} is unreadable; conflict — evidence preserved (${formatErr(err)})`,
      { cause: err, evidence: [markerRel] },
    );
  }
}

type RecoveryAction = 'publish' | 'commit-finish' | 'skip-published';

/** 类型化读取 post-commit 证据；缺席 → null，不可解析 → typed 冲突。 */
function readSkillCommitProof(
  parentFs: FileSystem,
  proofRel: string,
  ctx: InstallProtocolContext,
): SkillCommitProof | null {
  let raw: string;
  try {
    raw = parentFs.readSync(proofRel);
  } catch (err) {
    if (isFileNotFound(err)) return null;
    if ((err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return null;
    throw err;
  }
  try {
    return JSON.parse(raw) as SkillCommitProof;
  } catch (err) {
    throw installationError(
      ctx,
      'conflict',
      `Skill commit proof ${proofRel} is unreadable; conflict — evidence preserved (${formatErr(err)})`,
      { cause: err, evidence: [proofRel] },
    );
  }
}

/** 证据与 intent 的占有关联：installId + manifestHash 必须同时相符。 */
function commitProofMatches(
  proof: SkillCommitProof | null,
  intent: SkillInstallIntent,
  manifestHash: string,
): boolean {
  return proof !== null && proof.installId === intent.id && proof.manifestHash === manifestHash;
}

/** 恢复路径 target 身份判读（只续传/补登记能证明属于本 intent 的 target）。 */
async function classifyRecoveryTarget(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  intent: SkillInstallIntent,
  target: SkillInstallIntent['targets'][number],
  abs: string,
  ctx: InstallProtocolContext,
): Promise<RecoveryAction> {
  const parentFs = deps.fsFactory(path.dirname(abs));
  const base = path.basename(abs);
  const markerRel = `${base}/${SKILL_PUBLISH_MARKER}`;
  const manifestHash = sha256Hex(JSON.stringify(intent.manifest));
  const conflict = (detail: string): SkillInstallationError => installationError(
    ctx,
    'conflict',
    `Skill target "${abs}" identity cannot be proven for the interrupted install ` +
    `(${detail}); conflict — target/claim/snapshot evidence preserved, not overwritten`,
    { evidence: [abs] },
  );

  const targetPresent = await parentFs.stat(base).catch((err: unknown) => {
    if (isFileNotFound(err) || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return null;
    throw err;
  });

  if (intent.schema_version < 2 || target.preState === undefined) {
    if (target.state !== 'publishing') return 'publish';
    if (targetPresent === null) return 'publish';
    const marker = readSkillPublishMarker(parentFs, markerRel, ctx);
    return marker === null ? 'skip-published' : 'publish';
  }

  const preHash = target.preState === 'absent' ? null : target.preState.contentHash;
  const currentHash = targetPresent !== null ? targetContentHash(deps.fsFactory(abs)) : null;
  const marker = targetPresent !== null ? readSkillPublishMarker(parentFs, markerRel, ctx) : null;
  const markerOurs = marker !== null && marker.installId === intent.id && marker.manifestHash === manifestHash;

  if (target.state === 'pending') {
    if (targetPresent === null) return 'publish';
    if (preHash === null) {
      throw conflict('target appeared externally after the crash (preState=absent)');
    }
    if (currentHash === preHash) return 'publish';
    throw conflict('target bytes changed externally after the crash');
  }

  if (target.state === 'publishing') {
    if (targetPresent === null) return 'publish';
    if (marker !== null) {
      if (markerOurs) return 'publish';
      throw conflict('publish marker does not belong to this install intent');
    }
    if (currentHash === manifestHash) return 'skip-published';
    if (preHash !== null && currentHash === preHash) return 'publish';
    throw conflict('target was replaced externally with a marker-free directory');
  }

  if (marker !== null) {
    if (target.commitBranch === 'absent' && markerOurs) return 'commit-finish';
    throw conflict('committing state with an unexpected publish marker');
  }
  if (target.commitBranch === 'absent') {
    if (targetPresent === null) {
      throw conflict('target was deleted after the commit point (post-commit proof lost with it)');
    }
    const proof = readSkillCommitProof(parentFs, `${base}/${SKILL_COMMIT_PROOF}`, ctx);
    if (!commitProofMatches(proof, intent, manifestHash)) {
      throw conflict('post-commit proof is missing or does not belong to this install intent');
    }
    return 'skip-published';
  }
  if (target.commitBranch === 'existing') {
    if (targetPresent === null) return 'publish';
    if (currentHash === manifestHash) return 'skip-published';
    if (preHash !== null && currentHash === preHash) return 'publish';
    throw conflict('committing state with unrecognized target bytes');
  }
  throw conflict('committing state without a recorded commit branch');
}

/** 完成 absent 分支提交（committing + 本方 marker 在场）：复核落位证据后删 marker。 */
function finishAbsentBranchCommit(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  intent: SkillInstallIntent,
  abs: string,
  ctx: InstallProtocolContext,
): void {
  const parentFs = deps.fsFactory(path.dirname(abs));
  const base = path.basename(abs);
  const markerRel = `${base}/${SKILL_PUBLISH_MARKER}`;
  const proofRel = `${base}/${SKILL_COMMIT_PROOF}`;
  const expected = new Set([...intent.manifest.map((e) => `${base}/${e.path}`), markerRel, proofRel]);
  const actual = parentFs.listSync(base, { recursive: true }).filter((e) => e.isFile).map((e) => e.path);
  const extra = actual.filter((p) => !expected.has(p));
  const missing = intent.manifest.filter((e) => !actual.includes(`${base}/${e.path}`));
  const mismatched = intent.manifest.filter((e) => {
    if (!actual.includes(`${base}/${e.path}`)) return false;
    const content = parentFs.readSync(`${base}/${e.path}`);
    return sha256Hex(content) !== e.sha256;
  });
  if (extra.length > 0 || missing.length > 0 || mismatched.length > 0) {
    throw installationError(
      ctx,
      'conflict',
      `Skill target "${abs}" landing evidence is broken at commit finish ` +
      `(extra: ${extra.join(', ') || '-'}; missing: ${missing.map((e) => e.path).join(', ') || '-'}; ` +
      `mismatched: ${mismatched.map((e) => e.path).join(', ') || '-'}); conflict — evidence preserved`,
      { evidence: [abs] },
    );
  }
  const proof = readSkillCommitProof(parentFs, proofRel, ctx);
  if (!commitProofMatches(proof, intent, sha256Hex(JSON.stringify(intent.manifest)))) {
    throw installationError(
      ctx,
      'conflict',
      `Skill target "${abs}" post-commit proof is missing or does not belong to this install intent ` +
      `at commit finish; conflict — evidence preserved`,
      { evidence: [abs] },
    );
  }
  parentFs.deleteSync(markerRel);
}

/** 清理 target 根的 post-commit 身份证据；只清身份仍属于本 intent 的证据。 */
function cleanupCommitProof(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  abs: string,
  intent: SkillInstallIntent,
  ctx: InstallProtocolContext,
): void {
  const parentFs = deps.fsFactory(path.dirname(abs));
  const proofRel = `${path.basename(abs)}/${SKILL_COMMIT_PROOF}`;
  try {
    const proof = readSkillCommitProof(parentFs, proofRel, ctx);
    if (proof === null) {
      emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLEANUP, {
        resource: proofRel,
        kind: 'necessary',
        result: 'absent',
      });
      return;
    }
    if (!commitProofMatches(proof, intent, sha256Hex(JSON.stringify(intent.manifest)))) {
      throw installationError(
        ctx,
        'conflict',
        `Skill commit proof ${proofRel} does not belong to this install; evidence preserved`,
        { evidence: [proofRel] },
      );
    }
    try {
      parentFs.deleteSync(proofRel);
    } catch (err) {
      if (isFileNotFound(err) || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') {
        emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLEANUP, {
          resource: proofRel,
          kind: 'necessary',
          result: 'absent',
        });
        return;
      }
      throw err;
    }
    emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLEANUP, {
      resource: proofRel,
      kind: 'necessary',
      result: 'done',
    });
  } catch (cause) {
    emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLEANUP, {
      resource: proofRel,
      kind: 'necessary',
      result: 'failed',
      error: formatErr(cause),
    });
    if (cause instanceof SkillInstallationError && cause.kind === 'cleanup_incomplete') throw cause;
    throw installationError(
      ctx,
      'cleanup_incomplete',
      `Skill is published but commit proof cleanup is incomplete: ${proofRel}; ` +
      `install claim preserved (${formatErr(cause)})`,
      { cause, evidence: [proofRel] },
    );
  }
}

/* ---------- 版本池目标 import ---------- */

/**
 * 版本池目标经 owner import 发布。幂等：operationId 由稳定 intent.id 派生；
 * conflict = 他人已发布更新版本（候选保留，不覆盖）；busy 有界重试。
 */
async function importVersionPoolTarget(
  versions: SkillVersions,
  opts: { skillName: string; snapshotAbs: string; intent: SkillInstallIntent },
  ctx: InstallProtocolContext,
): Promise<void> {
  const basis = {
    actor: 'user-install',
    reason: `skill install ${opts.skillName} from ${opts.intent.source}`,
    sourceRefs: [opts.intent.source],
  };
  const MAX_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const suffix = attempt === 0 ? '' : `-retry${attempt}`;
    let result;
    try {
      result = await versions.importSkill({
        name: opts.skillName,
        source: opts.snapshotAbs,
        operationId: `install-${opts.intent.id}-dispatch${suffix}`,
        basis,
      });
    } catch (err) {
      throw installationError(
        ctx,
        'io_failed',
        `Skill "${opts.skillName}" version pool publish failed (${formatErr(err)})`,
        { cause: err, evidence: [opts.snapshotAbs] },
      );
    }
    if (result.kind === 'published') return;
    if (result.kind === 'conflict') {
      throw installationError(
        ctx,
        'conflict',
        `Skill "${opts.skillName}" dispatch publish conflict: a newer version ${result.current} was published concurrently ` +
        `(candidate ${result.retainedCandidate} retained, not overwritten); retry the command to update on the new base`,
        {
          evidence: [opts.snapshotAbs],
          diagnostics: [
            ...ctx.diagnostics,
            { stage: 'version_pool_publish', path: opts.snapshotAbs, error: result },
          ],
        },
      );
    }
  }
  throw installationError(
    ctx,
    'busy',
    `Skill "${opts.skillName}" dispatch publish stayed busy after ${MAX_ATTEMPTS} attempts; ` +
    `install intent preserved, retry the command to resume`,
    {
      evidence: [opts.snapshotAbs],
      diagnostics: [...ctx.diagnostics, { stage: 'version_pool_publish_busy', path: opts.snapshotAbs, error: 'busy' }],
    },
  );
}

/* ---------- claim / intent ---------- */

/**
 * 只读判读既有 claim：缺席 → null；不可读/不可解析 fail-loud，绝不当 absent。
 */
export function probeInstallIntentReadonly(
  claimFs: FileSystem,
  claimRel: string,
  skillName: string,
  ctx: InstallProtocolContext,
): SkillInstallIntent | null {
  let raw: string;
  try {
    raw = claimFs.readSync(claimRel);
  } catch (err) {
    if (isFileNotFound(err) || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') return null;
    throw installationError(
      ctx,
      'io_failed',
      `Skill "${skillName}" install claim exists but is unreadable: ${claimRel}; ` +
      `inspect manually (${formatErr(err)})`,
      { cause: err, evidence: [claimRel] },
    );
  }
  try {
    return JSON.parse(raw) as SkillInstallIntent;
  } catch (err) {
    throw installationError(
      ctx,
      'unsupported_record',
      `Skill "${skillName}" install claim is malformed: ${claimRel}; evidence preserved, remove it manually to retry`,
      { cause: err, evidence: [claimRel] },
    );
  }
}

/**
 * 支持性判定：在任何 holder 接管写入之前拒绝本版本不支持的事务。
 * 布局拒绝优先于 holder 存活判定。
 */
export function assertSupportedInstallIntent(
  intent: SkillInstallIntent,
  claimRel: string,
  opts: {
    skillName: string;
    source: string;
    pinned: boolean;
    localMotionLayout?: true;
  },
  ctx: InstallProtocolContext,
): void {
  if (typeof intent.schema_version !== 'number' ||
      ![1, 2, 3, 4].includes(intent.schema_version)) {
    throw installationError(
      ctx,
      'unsupported_record',
      `Skill "${opts.skillName}" has an install claim with an unsupported schema version ` +
      `(${String(intent.schema_version)}; claim: ${claimRel}); evidence preserved, not rewritten — ` +
      `recover this transaction with the matching CLI version`,
      { evidence: [claimRel] },
    );
  }
  if (opts.localMotionLayout === true && intent.schema_version !== 4 &&
      intent.targets.some((t) => t.id === 'user')) {
    throw installationError(
      ctx,
      'unsupported_record',
      `Skill "${opts.skillName}" has an interrupted install recorded against the legacy workspace ` +
      `skills target (claim: ${claimRel}, schema ${intent.schema_version}); the user target is now ` +
      `the Motion self skills directory — evidence (intent/snapshot/marker) preserved, targets not rewritten; ` +
      `recover this transaction with a pre-Phase-1929 CLI version, then re-install`,
      { evidence: [claimRel] },
    );
  }
  if (intent.skillName !== opts.skillName) {
    throw installationError(
      ctx,
      'conflict',
      `Skill "${opts.skillName}" has an interrupted install with a different source payload ` +
      `(claim: ${claimRel}, source: ${intent.source}); evidence preserved, remove it manually to retry`,
      { evidence: [claimRel] },
    );
  }
  if (!opts.pinned && intent.source !== opts.source) {
    throw installationError(
      ctx,
      'conflict',
      `Skill "${opts.skillName}" has an interrupted install with a different source payload ` +
      `(claim: ${claimRel}, source: ${intent.source}); evidence preserved, remove it manually to retry`,
      { evidence: [claimRel] },
    );
  }
}

function captureSkillInstallHolder(): SkillInstallHolder {
  return { version: 1, capture: captureCurrentProcessRef() };
}

/** Preserve the complete holder facts and derive only the takeover decision. */
function observeSkillInstallHolder(intent: SkillInstallIntent): SkillInstallHolderObservation {
  const hasNewEnvelope = intent.holder !== undefined;
  const raw: unknown = hasNewEnvelope
    ? intent.holder
    : {
        version: 0,
        pid: intent.pid,
        ...(typeof intent.process_start_time === 'string'
          ? { startTime: intent.process_start_time }
          : {}),
      };
  const capture = hasNewEnvelope ? intent.holder?.capture : undefined;
  if (hasNewEnvelope && (intent.holder?.version !== 1
      || capture === undefined || typeof capture !== 'object' || capture === null)) {
    return { raw, decision: 'retain' };
  }
  if (capture !== undefined && capture.kind !== 'captured') {
    return { raw, capture, decision: 'retain' };
  }

  const decoded = decodeProcessRef(capture?.kind === 'captured' ? capture.value : raw);
  if (decoded.kind !== 'decoded') return { raw, capture, decoded, decision: 'retain' };
  const observed = inspectProcessRef(decoded.value);
  return {
    raw,
    capture,
    decoded,
    observed,
    decision: observed.kind === 'gone' ? 'takeover' : 'retain',
  };
}

/**
 * 判读既有 claim：活/unknown holder → in-progress 冲突；仅 gone holder → 接管身份
 * 后交调用方做 payload 判读。
 */
function readExistingInstallIntent(
  claimFs: FileSystem,
  claimRel: string,
  skillName: string,
  requestCtx: InstallProtocolContext,
  options: Pick<RunSkillInstallOptions, 'srcAbs' | 'pinned' | 'localMotionLayout' | 'targets'>,
): SkillInstallIntent {
  let raw: string;
  try {
    raw = claimFs.readSync(claimRel);
  } catch (err) {
    throw installationError(
      requestCtx,
      'io_failed',
      `Skill "${skillName}" install claim exists but is unreadable: ${claimRel}; ` +
      `inspect manually (${formatErr(err)})`,
      { cause: err, evidence: [claimRel] },
    );
  }
  let intent: SkillInstallIntent;
  try {
    intent = JSON.parse(raw) as SkillInstallIntent;
  } catch (err) {
    throw installationError(
      requestCtx,
      'unsupported_record',
      `Skill "${skillName}" install claim is malformed: ${claimRel}; evidence preserved, remove it manually to retry`,
      { cause: err, evidence: [claimRel] },
    );
  }
  assertSupportedInstallIntent(intent, claimRel, {
    skillName,
    source: options.srcAbs,
    pinned: options.pinned,
    localMotionLayout: options.localMotionLayout,
  }, requestCtx);
  const ctx: InstallProtocolContext = {
    ...requestCtx,
    operationId: intent.id,
    sourceVersion: intent.sourceVersion,
    targets: intentTargetViews(intent, options.targets),
  };
  const holderObservation = observeSkillInstallHolder(intent);
  if (holderObservation.decision !== 'takeover') {
    const outcome = holderObservation.observed?.kind
      ?? holderObservation.decoded?.kind
      ?? holderObservation.capture?.kind
      ?? 'invalid_holder';
    emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLAIM, {
      result: 'rejected',
      claim: claimRel,
      holder: { pid: intent.pid, observation: outcome },
    });
    throw installationError(
      ctx,
      'in_progress',
      `Skill "${skillName}" install already in progress or has an unverifiable holder `
      + `(pid=${intent.pid}, observation=${outcome}); `
      + `if it was interrupted, inspect ${claimRel} and its preserved evidence before retrying`,
      {
        evidence: [claimRel],
        diagnostics: [...ctx.diagnostics, { stage: 'holder_observation', path: claimRel, error: holderObservation.raw }],
      },
    );
  }
  // 先把旧 holder 的完整 gone 证据与新 capture 一起落盘，再允许调用方改写目标。
  const holder = captureSkillInstallHolder();
  intent.holder_observation = holderObservation;
  intent.holder = holder;
  intent.pid = process.pid;
  delete intent.process_start_time;
  intent.token = newShortUuid();
  persistInstallRecord(() => claimFs.writeAtomicSync(claimRel, JSON.stringify(intent, null, 2)), claimRel, ctx);
  emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLAIM, {
    result: 'takeover',
    claim: claimRel,
    holder_observation: holderObservation,
  });
  return intent;
}

/* ---------- 安装主流程 ---------- */

export interface RunSkillInstallTarget {
  id: string;
  absPath: string;
  kind: 'directory' | 'version_pool';
}

export interface RunSkillInstallOptions {
  skillName: string;
  srcAbs: string;
  claimFs: FileSystem;
  claimRel: string;
  targets: RunSkillInstallTarget[];
  /** 绑定安装服务现有版本资源获取器；仅实际 query/export/import 前调用。 */
  getVersions(): Promise<SkillVersions>;
  /** 池来源模式：fresh 才选当前 published commit；恢复以 intent 内 sourceVersion 为准。 */
  pinned: boolean;
  /** 本地安装 user 目标采用 Motion 自有 skills 布局（schema 4）。 */
  localMotionLayout?: true;
  diagnostics: SkillInstallationDiagnostic[];
  /** F：安装业务审计 sink 与本次调用的请求关联 id。 */
  audit: AuditLog;
  requestId: string;
}

/**
 * intent target id → 本次绑定的目标资源。历史池安装 claim 记录业务角色 id
 * （`claw`），新 owner 以中立 id 绑定；单目标安装按位置兼容旧记录，不把历史
 * 磁盘字符串变成模块依赖。
 */
function resolveTargetRef(
  intent: SkillInstallIntent,
  targets: readonly RunSkillInstallTarget[],
  intentTargetId: string,
): RunSkillInstallTarget | undefined {
  const exact = targets.find((t) => t.id === intentTargetId);
  if (exact !== undefined) return exact;
  if (targets.length === 1 && intent.targets.length === 1) return targets[0];
  return undefined;
}

export interface RunSkillInstallResult {
  operationId: string;
  resumed: boolean;
  sourceVersion?: string;
  targets: readonly SkillInstallationTarget[];
}

export async function runSkillInstall(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  opts: RunSkillInstallOptions,
): Promise<RunSkillInstallResult> {
  const claimDirRel = path.posix.dirname(opts.claimRel);
  const claimParentAbs = path.dirname(opts.claimFs.resolve(opts.claimRel));
  const diagnostics = opts.diagnostics;

  let intent: SkillInstallIntent | undefined;
  let resumed = false;
  let snapshotAbs: string | null = null;

  const ctx: InstallProtocolContext = {
    name: opts.skillName,
    get operationId(): string | undefined { return intent?.id; },
    get sourceVersion(): string | undefined { return intent?.sourceVersion; },
    get targets(): readonly SkillInstallationTarget[] {
      if (intent !== undefined) return intentTargetViews(intent, opts.targets);
      return opts.targets.map((t) => ({
        kind: t.kind,
        directory: t.absPath,
        state: 'pending' as const,
      }));
    },
    diagnostics,
    audit: opts.audit,
    requestId: opts.requestId,
  };

  const requireVersions = async (): Promise<SkillVersions> => {
    try {
      return await opts.getVersions();
    } catch (cause) {
      throw installationError(
        ctx,
        'io_failed',
        'Skill version resources could not be initialized',
        {
          cause,
          evidence: [
            opts.claimFs.resolve(opts.claimRel),
            ...(cause instanceof SkillVersionError ? cause.evidence : []),
          ],
          diagnostics: [
            ...ctx.diagnostics,
            { stage: 'version_resources_init', error: cause },
          ],
        },
      );
    }
  };

  /**
   * 只在真正需要新来源时读取当前 published 版本（H）：fresh 池安装一次；
   * legacy 无固定版本、需要发布且无可用快照时一次，仅作 manifest 比较材料。
   * 已固定版本/仅清理路径不得经过本查询。
   */
  const selectCurrentPublishedVersion = async (): Promise<string> => {
    const versions = await requireVersions();
    try {
      return (await versions.readPublished(opts.skillName)).sourceVersion;
    } catch (error) {
      if (error instanceof SkillVersionError && error.kind === 'not_found') {
        throw installationError(
          ctx,
          'source_missing',
          `dispatch-skill "${opts.skillName}" not found`,
          { cause: error, evidence: [opts.claimFs.resolve(opts.claimRel)] },
        );
      }
      if (error instanceof SkillVersionError) {
        throw installationError(
          ctx,
          'source_version_unavailable',
          `Skill "${opts.skillName}" published source version is unavailable: ${error.message}`,
          { cause: error, evidence: error.evidence },
        );
      }
      throw installationError(
        ctx,
        'io_failed',
        `Skill "${opts.skillName}" published source could not be read`,
        { cause: error, evidence: [opts.claimFs.resolve(opts.claimRel)] },
      );
    }
  };

  // claim 是否已在场（恢复/冲突判读路径）——未知 I/O 原样上抛，不当可写。
  let claimExisted = true;
  try {
    opts.claimFs.statSync(opts.claimRel);
  } catch (err) {
    if (isFileNotFound(err) || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') {
      claimExisted = false;
    } else {
      throw installationError(
        ctx,
        'io_failed',
        `Skill "${opts.skillName}" install claim state is unreadable: ${opts.claimRel}`,
        { cause: err, evidence: [opts.claimRel] },
      );
    }
  }

  const exportPinnedSnapshot = async (version: string, destAbs: string): Promise<void> => {
    const versions = await requireVersions();
    try {
      await versions.exportSkillVersion({ name: opts.skillName, version, destination: destAbs });
    } catch (err) {
      throw installationError(
        ctx,
        'source_version_unavailable',
        `Skill "${opts.skillName}" pinned source version ${version} cannot be exported ` +
        `(${formatErr(err)}); fail-closed — install claim ${opts.claimRel} preserved, not falling back to live bytes`,
        { cause: err, evidence: [opts.claimRel, destAbs] },
      );
    }
  };

  if (!claimExisted) {
    const holder = captureSkillInstallHolder();
    const token = newShortUuid();
    const snapName = `${SKILL_SOURCE_SNAPSHOT_PREFIX}${opts.skillName}-${token}`;
    const snapAbs = path.join(claimParentAbs, snapName);
    const targetsWithPreState: SkillInstallIntent['targets'] = [];
    for (const t of opts.targets) {
      if (t.kind === 'version_pool') {
        targetsWithPreState.push({ id: t.id, state: 'pending' });
        continue;
      }
      const present = await deps.fsFactory(path.dirname(t.absPath)).stat(path.basename(t.absPath))
        .catch((err: unknown) => {
          if (isAbsentError(err)) return null;
          throw installationError(
            ctx,
            'io_failed',
            `Skill target "${t.absPath}" state is unreadable before install (${formatErr(err)}); not overwritten`,
            { cause: err, evidence: [t.absPath] },
          );
        });
      targetsWithPreState.push({
        id: t.id,
        state: 'pending',
        preState: present === null
          ? 'absent'
          : { contentHash: targetContentHash(deps.fsFactory(t.absPath)) },
      });
    }
    if (opts.pinned) {
      const pinnedVersion = await selectCurrentPublishedVersion();
      await opts.claimFs.ensureDir(claimDirRel);
      const fresh: SkillInstallIntent = {
        schema_version: 3,
        token,
        id: newShortUuid(),
        skillName: opts.skillName,
        source: opts.srcAbs,
        sourceVersion: pinnedVersion,
        pid: process.pid,
        holder,
        startedAt: new Date().toISOString(),
        manifest: [],
        sourceSnapshot: snapName,
        targets: targetsWithPreState,
      };
      try {
        opts.claimFs.writeExclusiveSync(opts.claimRel, JSON.stringify(fresh, null, 2));
        intent = fresh;
        emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLAIM, {
          result: 'acquired',
          claim: opts.claimRel,
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw installationError(
            ctx,
            'io_failed',
            `Skill "${opts.skillName}" install claim could not be created: ${opts.claimRel}`,
            { cause: err, evidence: [opts.claimRel] },
          );
        }
      }
      if (intent !== undefined) {
        await exportPinnedSnapshot(pinnedVersion, snapAbs);
        fresh.manifest = computeSkillSourceManifest(deps.fsFactory(snapAbs));
        persistInstallRecord(
          () => opts.claimFs.writeAtomicSync(opts.claimRel, JSON.stringify(fresh, null, 2)),
          opts.claimRel,
          ctx,
        );
        snapshotAbs = snapAbs;
      }
    } else {
      const manifest = await materializeSourceSnapshot(deps, opts.srcAbs, snapAbs, null, ctx);
      const fresh: SkillInstallIntent = {
        schema_version: opts.localMotionLayout === true ? 4 : 2,
        token,
        id: newShortUuid(),
        skillName: opts.skillName,
        source: opts.srcAbs,
        pid: process.pid,
        holder,
        startedAt: new Date().toISOString(),
        manifest,
        sourceSnapshot: snapName,
        targets: targetsWithPreState,
      };
      try {
        opts.claimFs.writeExclusiveSync(opts.claimRel, JSON.stringify(fresh, null, 2));
        intent = fresh;
        emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLAIM, {
          result: 'acquired',
          claim: opts.claimRel,
        });
        snapshotAbs = snapAbs;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw installationError(
            ctx,
            'io_failed',
            `Skill "${opts.skillName}" install claim could not be created: ${opts.claimRel}`,
            { cause: err, evidence: [opts.claimRel] },
          );
        }
        await deps.fsFactory(claimParentAbs).removeDir(snapName).catch((cleanupErr: unknown) => {
          // silent: recorded in installation diagnostics for the caller/owner audit.
          diagnostics.push({ stage: 'snapshot_cleanup', path: snapName, error: cleanupErr });
        });
      }
    }
  }

  if (intent === undefined) {
    // 接管写之前再次只读支持性判定（覆盖入口前检后出现的旧/损坏 claim）。
    const probed = probeInstallIntentReadonly(opts.claimFs, opts.claimRel, opts.skillName, ctx);
    if (probed !== null) {
      assertSupportedInstallIntent(probed, opts.claimRel, {
        skillName: opts.skillName,
        source: opts.srcAbs,
        pinned: opts.pinned,
        localMotionLayout: opts.localMotionLayout,
      }, ctx);
    }
    intent = readExistingInstallIntent(
      opts.claimFs, opts.claimRel, opts.skillName, ctx, opts,
    );
    resumed = true;
    const needsPublish = intent.targets.some((t) => t.state !== 'published');
    if (needsPublish && intent.sourceVersion !== undefined) {
      const sourceVersion = intent.sourceVersion;
      const snapName = typeof intent.sourceSnapshot === 'string' && intent.sourceSnapshot !== ''
        ? intent.sourceSnapshot
        : `${SKILL_SOURCE_SNAPSHOT_PREFIX}${opts.skillName}-${intent.token}`;
      const candidate = path.join(claimParentAbs, snapName);
      const snapPresent = await observeTargetPresence(deps.fsFactory(candidate), '.', candidate, ctx);
      if (intent.manifest.length === 0) {
        if (snapPresent) {
          await deps.fsFactory(claimParentAbs).removeDir(snapName).catch((cleanupErr: unknown) => {
            // silent: recorded in installation diagnostics for the caller/owner audit.
            diagnostics.push({ stage: 'snapshot_cleanup', path: snapName, error: cleanupErr });
          });
        }
        await exportPinnedSnapshot(sourceVersion, candidate);
        intent.manifest = computeSkillSourceManifest(deps.fsFactory(candidate));
        intent.sourceSnapshot = snapName;
        persistInstallRecord(
          () => opts.claimFs.writeAtomicSync(opts.claimRel, JSON.stringify(intent, null, 2)),
          opts.claimRel,
          ctx,
        );
        snapshotAbs = candidate;
      } else if (snapPresent) {
        const snapManifest = computeSkillSourceManifest(deps.fsFactory(candidate));
        if (JSON.stringify(snapManifest) !== JSON.stringify(intent.manifest)) {
          throw installationError(
            ctx,
            'conflict',
            `Skill "${opts.skillName}" source snapshot "${snapName}" does not match ` +
            `its install intent (claim: ${opts.claimRel}); conflict — evidence preserved`,
            { evidence: [candidate, opts.claimRel] },
          );
        }
        snapshotAbs = candidate;
      } else {
        await exportPinnedSnapshot(sourceVersion, candidate);
        const rebuilt = computeSkillSourceManifest(deps.fsFactory(candidate));
        if (JSON.stringify(rebuilt) !== JSON.stringify(intent.manifest)) {
          throw installationError(
            ctx,
            'conflict',
            `Skill "${opts.skillName}" pinned source version ${sourceVersion} no longer matches ` +
            `its install intent payload (claim: ${opts.claimRel}); conflict — evidence preserved, not overwritten`,
            { evidence: [candidate, opts.claimRel] },
          );
        }
        intent.sourceSnapshot = snapName;
        persistInstallRecord(
          () => opts.claimFs.writeAtomicSync(opts.claimRel, JSON.stringify(intent, null, 2)),
          opts.claimRel,
          ctx,
        );
        snapshotAbs = candidate;
      }
    } else if (needsPublish) {
      if (typeof intent.sourceSnapshot === 'string' && intent.sourceSnapshot !== '') {
        const candidate = path.join(claimParentAbs, intent.sourceSnapshot);
        if (await observeTargetPresence(deps.fsFactory(candidate), '.', candidate, ctx)) {
          const snapManifest = computeSkillSourceManifest(deps.fsFactory(candidate));
          if (JSON.stringify(snapManifest) !== JSON.stringify(intent.manifest)) {
            throw installationError(
              ctx,
              'conflict',
              `Skill "${opts.skillName}" source snapshot "${intent.sourceSnapshot}" does not match ` +
              `its install intent (claim: ${opts.claimRel}); conflict — evidence preserved`,
              { evidence: [candidate, opts.claimRel] },
            );
          }
          snapshotAbs = candidate;
        }
      }
      if (snapshotAbs === null) {
        const snapName = `${SKILL_SOURCE_SNAPSHOT_PREFIX}${opts.skillName}-${intent.token}`;
        const candidate = path.join(claimParentAbs, snapName);
        if (opts.pinned) {
          // legacy 无 sourceVersion：用当前 published 导出物作「live 等价物」比对，
          // 相符才恢复；不把当前 commit 追认成旧 intent 的来源。
          const comparatorVersion = await selectCurrentPublishedVersion();
          await exportPinnedSnapshot(comparatorVersion, candidate);
          const liveManifest = computeSkillSourceManifest(deps.fsFactory(candidate));
          if (JSON.stringify(liveManifest) !== JSON.stringify(intent.manifest)) {
            await deps.fsFactory(claimParentAbs).removeDir(snapName).catch((cleanupErr: unknown) => {
              // silent: recorded in installation diagnostics for the caller/owner audit.
              diagnostics.push({ stage: 'snapshot_comparator_cleanup', path: snapName, error: cleanupErr });
            });
            throw installationError(
              ctx,
              'conflict',
              `Skill "${opts.skillName}" has an interrupted install with a different source payload ` +
              `(claim: ${opts.claimRel}, source: ${intent.source}); evidence preserved, remove it manually to retry`,
              { evidence: [opts.claimRel, candidate] },
            );
          }
          snapshotAbs = candidate;
        } else {
          const liveManifest = computeSkillSourceManifest(deps.fsFactory(opts.srcAbs));
          if (JSON.stringify(liveManifest) !== JSON.stringify(intent.manifest)) {
            throw installationError(
              ctx,
              'conflict',
              `Skill "${opts.skillName}" has an interrupted install with a different source payload ` +
              `(claim: ${opts.claimRel}, source: ${intent.source}); evidence preserved, remove it manually to retry`,
              { evidence: [opts.claimRel, opts.srcAbs] },
            );
          }
          snapshotAbs = candidate;
          await materializeSourceSnapshot(deps, opts.srcAbs, snapshotAbs, intent.manifest, ctx);
        }
        intent.sourceSnapshot = snapName;
        persistInstallRecord(
          () => opts.claimFs.writeAtomicSync(opts.claimRel, JSON.stringify(intent, null, 2)),
          opts.claimRel,
          ctx,
        );
      }
    }
  }

  emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_SOURCE_FIXED, {
    operation_id: intent.id,
    ...(intent.sourceVersion !== undefined
      ? { source_version: intent.sourceVersion }
      : { manifest_hash: sha256Hex(JSON.stringify(intent.manifest)) }),
    attempts: diagnostics.filter((d) => d.stage.startsWith('source_snapshot')).length,
  });

  sweepStaleSourceSnapshots(
    opts.claimFs,
    claimDirRel,
    opts.skillName,
    snapshotAbs !== null ? intent.sourceSnapshot : undefined,
    diagnostics,
  );

  if (snapshotAbs !== null) {
    const persistIntent = (unknownTargetId?: string): void => {
      const targets = unknownTargetId === undefined
        ? undefined
        : intentTargetViews(intent, opts.targets, unknownTargetId);
      persistInstallRecord(
        () => opts.claimFs.writeAtomicSync(opts.claimRel, JSON.stringify(intent, null, 2)),
        opts.claimRel,
        ctx,
        targets,
      );
    };
    for (const target of intent.targets) {
      if (target.state === 'published') continue;
      const ref = resolveTargetRef(intent, opts.targets, target.id);
      if (!ref) {
        throw installationError(
          ctx,
          'conflict',
          `Install intent for skill "${opts.skillName}" references unknown target "${target.id}" ` +
          `(claim: ${opts.claimRel}); evidence preserved, not overwriting`,
          { evidence: [opts.claimRel] },
        );
      }
      if (ref.kind === 'version_pool') {
        const versions = await requireVersions();
        emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
          target: ref.absPath,
          kind: ref.kind,
          phase: 'prepare',
          branch: 'import',
        });
        target.state = 'publishing';
        persistIntent(target.id);
        await importVersionPoolTarget(versions, { skillName: opts.skillName, snapshotAbs, intent }, ctx);
        target.state = 'published';
        delete target.commitBranch;
        persistIntent(target.id);
        emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
          target: ref.absPath,
          kind: ref.kind,
          phase: 'commit',
          branch: 'import',
          result: 'published',
        });
        continue;
      }
      if (resumed) {
        let action: RecoveryAction;
        try {
          action = await classifyRecoveryTarget(deps, intent, target, ref.absPath, ctx);
        } catch (err) {
          if (err instanceof SkillInstallationError) throw err;
          throw installationError(
            ctx,
            'io_failed',
            `Skill target "${ref.absPath}" recovery classification failed (${formatErr(err)}); ` +
            `target/claim/snapshot evidence preserved`,
            { cause: err, evidence: [ref.absPath, opts.claimRel] },
          );
        }
        if (action === 'skip-published') {
          target.state = 'published';
          delete target.commitBranch;
          persistIntent(target.id);
          emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
            target: ref.absPath,
            kind: ref.kind,
            phase: 'recovery',
            result: 'skip-published',
          });
          continue;
        }
        if (action === 'commit-finish') {
          try {
            finishAbsentBranchCommit(deps, intent, ref.absPath, ctx);
          } catch (err) {
            if (err instanceof SkillInstallationError) throw err;
            throw installationError(
              ctx,
              'io_failed',
              `Skill target "${ref.absPath}" commit finish failed (${formatErr(err)}); ` +
              `target/claim/snapshot evidence preserved`,
              { cause: err, evidence: [ref.absPath, opts.claimRel] },
            );
          }
          target.state = 'published';
          delete target.commitBranch;
          persistIntent(target.id);
          emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
            target: ref.absPath,
            kind: ref.kind,
            phase: 'recovery',
            branch: 'absent',
            result: 'commit-finish',
          });
          continue;
        }
      }
      emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
        target: ref.absPath,
        kind: ref.kind,
        phase: 'prepare',
      });
      target.state = 'publishing';
      persistIntent(target.id);
      try {
        await publishSkillDirSwap(deps, snapshotAbs, ref.absPath, intent.manifest, {
          originSourceAbs: intent.source,
          installId: intent.id,
          beforeCommit: (branch) => {
            target.commitBranch = branch;
            target.state = 'committing';
            persistIntent();
            emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
              target: ref.absPath,
              kind: ref.kind,
              phase: 'commit-point',
              branch,
            });
          },
        }, ctx);
      } catch (err) {
        emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
          target: ref.absPath,
          kind: ref.kind,
          phase: 'publish',
          result: 'failed',
          error: formatErr(err),
        });
        if (err instanceof SkillInstallationError) throw err;
        throw installationError(
          ctx,
          'io_failed',
          `Skill publication to "${ref.absPath}" did not complete (${formatErr(err)}); claim preserved`,
          { cause: err, evidence: [ref.absPath, opts.claimRel] },
        );
      }
      target.state = 'published';
      delete target.commitBranch;
      persistIntent(target.id);
      emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
        target: ref.absPath,
        kind: ref.kind,
        phase: 'commit',
        result: 'published',
      });
    }
  }

  // fresh / mixed / all-published 都经过同一清理终结段。版本池目标由版本服务
  // 发布，绝不跨 owner 读删。必要 proof 清理失败阻断成功回执。
  for (const target of intent.targets) {
    if (target.state !== 'published') {
      throw installationError(
        ctx,
        'io_failed',
        `Skill install target ${target.id} is not published; claim preserved`,
        { evidence: [opts.claimRel] },
      );
    }
    const ref = resolveTargetRef(intent, opts.targets, target.id);
    if (ref === undefined) {
      throw installationError(
        ctx,
        'conflict',
        `Unknown skill install target ${target.id}; claim preserved`,
        { evidence: [opts.claimRel] },
      );
    }
    if (ref.kind === 'version_pool') continue;
    cleanupCommitProof(deps, ref.absPath, intent, ctx);
  }

  if (snapshotAbs !== null) {
    const snapshotLocation = snapshotAbs;
    let snapshotResult: 'done' | 'failed' = 'done';
    await deps.fsFactory(claimParentAbs).removeDir(path.basename(snapshotLocation)).catch((err: unknown) => {
      // silent: recorded in installation diagnostics for the caller/owner audit.
      snapshotResult = 'failed';
      diagnostics.push({ stage: 'snapshot_final_cleanup', path: snapshotLocation, error: err });
    });
    emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLEANUP, {
      resource: snapshotLocation,
      kind: 'final',
      result: snapshotResult,
    });
  }

  let claimResult: 'done' | 'failed' = 'done';
  try {
    opts.claimFs.deleteSync(opts.claimRel);
  } catch (err) {
    // silent: recorded in installation diagnostics for the caller/owner audit.
    claimResult = 'failed';
    diagnostics.push({ stage: 'claim_release', path: opts.claimRel, error: err });
  }
  emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLEANUP, {
    resource: opts.claimRel,
    kind: 'final',
    result: claimResult,
  });
  return {
    operationId: intent.id,
    resumed,
    sourceVersion: intent.sourceVersion,
    targets: intentTargetViews(intent, opts.targets),
  };
}
