/**
 * @module L2c.SkillSystem.InstallationProtocol
 * L2 SkillSystem 创建式安装协议。
 *
 * 安装只创建缺席目标：来源先固定为临时快照，随后逐目标交付。没有持久安装
 * 记录、接管或恢复；中断即失败，已交付目标保留其实际状态。
 */

import * as path from 'path';
import { formatErr, newShortUuid, sha256Hex } from '../node-utils/index.js';
import { copyDirectoryConfirmed, isFileNotFound, type FileSystem } from '../fs/index.js';
import type { AuditLog } from '../audit/index.js';
import { SkillVersionError } from './version-types.js';
import type { SkillPool } from './skill-pool.js';
import { SKILL_AUDIT_EVENTS } from './audit-events.js';
import { SKILL_PUBLISH_MARKER, SKILL_SOURCE_SNAPSHOT_PREFIX } from './skill-paths.js';
import {
  SkillInstallationError,
  type SkillInstallationDiagnostic,
  type SkillInstallationErrorKind,
  type SkillInstallationTarget,
} from './installation-types.js';

export interface SkillSourceManifestEntry {
  path: string;
  size: number;
  sha256: string;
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

/** 安装业务审计事实；审计失败只记录诊断，不覆盖业务事实。 */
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

/** 源快照 manifest（路径+大小+内容 hash，排序确定）。 */
function computeSkillSourceManifest(sourceFs: FileSystem): SkillSourceManifestEntry[] {
  return sourceFs
    .listSync('.', { recursive: true })
    .filter((e) => e.isFile)
    .map((e) => ({ path: e.path, size: e.size, sha256: sha256Hex(sourceFs.readSync(e.path)) }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** source 快照物化的有界重试次数（source 持续变化 → fail-closed）。 */
const SOURCE_SNAPSHOT_MAX_ATTEMPTS = 3;

/** source 根发布态 marker 的三态探测。 */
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

/** 把可变 source materialize 成本次安装独占的不可变快照目录。 */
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
    if (expectedManifest !== null && JSON.stringify(snapManifest) !== JSON.stringify(expectedManifest)) {
      throw installationError(ctx, 'io_failed', `Skill source "${srcAbs}" does not match the expected payload`, {
        evidence: [srcAbs, snapshotAbs],
      });
    }
    return snapManifest;
  }
  try {
    await parentFs.removeDir(snapBase);
  } catch (err) { // silent: failed snapshot cleanup is retained as a structured diagnostic.
    ctx.diagnostics.push({ stage: 'snapshot_failed_cleanup', path: snapBase, error: err });
  }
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
 * 同名技能陈旧来源快照的保留清扫 helper。孤儿快照回收规则仍属设计未决项，
 * 创建式主流程本步不调用它。
 */
export function sweepStaleSourceSnapshots(
  snapshotFs: FileSystem,
  snapshotDirRel: string,
  skillName: string,
  keepName: string | undefined,
  diagnostics: SkillInstallationDiagnostic[],
): void {
  const prefix = `${SKILL_SOURCE_SNAPSHOT_PREFIX}${skillName}-`;
  let entries: { name: string; isDirectory: boolean }[];
  try {
    entries = snapshotFs.listSync(snapshotDirRel, { includeDirs: true });
  } catch (err) {
    diagnostics.push({ stage: 'snapshot_sweep_list', path: snapshotDirRel, error: err });
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory || !e.name.startsWith(prefix)) continue;
    if (keepName !== undefined && e.name === keepName) continue;
    try {
      snapshotFs.removeDirSync(`${snapshotDirRel}/${e.name}`);
    } catch (err) { // silent: stale snapshot removal is retained as a structured diagnostic.
      diagnostics.push({ stage: 'snapshot_sweep_remove', path: e.name, error: err });
    }
  }
}

/** 只创建缺席目录；marker 删除前目标对 registry 保持不可消费。 */
async function createSkillDir(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  snapshotAbs: string,
  destAbs: string,
  manifest: SkillSourceManifestEntry[],
  installId: string,
  ctx: InstallProtocolContext,
): Promise<void> {
  const parent = path.dirname(destAbs);
  const base = path.basename(destAbs);
  const parentFs = deps.fsFactory(parent);
  await parentFs.ensureDir('.');
  const stageName = `.skill-staging-${newShortUuid()}`;
  await copyDirectoryConfirmed(deps, snapshotAbs, path.join(parent, stageName));
  try {
    parentFs.mkdirExclusiveSync(base);
  } catch (err) {
    await parentFs.removeDir(stageName).catch((e: unknown) =>
      ctx.diagnostics.push({ stage: 'staging_cleanup', path: stageName, error: e }));
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw installationError(ctx, 'target_exists',
        `Skill target "${destAbs}" already exists; install only creates (delete it first to replace)`,
        { evidence: [destAbs], cause: err });
    }
    throw err;
  }
  const markerRel = `${base}/${SKILL_PUBLISH_MARKER}`;
  parentFs.writeAtomicSync(markerRel, JSON.stringify({ installId, startedAt: new Date().toISOString() }));
  for (const entry of manifest) {
    parentFs.linkExclusiveSync(`${stageName}/${entry.path}`, `${base}/${entry.path}`);
  }
  const expected = new Set([...manifest.map(e => `${base}/${e.path}`), markerRel]);
  const extra = parentFs.listSync(base, { recursive: true }).filter(e => e.isFile).map(e => e.path).filter(p => !expected.has(p));
  if (extra.length > 0) {
    throw installationError(ctx, 'io_failed',
      `Skill target "${destAbs}" was modified during install (unexpected: ${extra.join(', ')}); evidence preserved`,
      { evidence: [destAbs] });
  }
  parentFs.deleteSync(markerRel);
  await parentFs.removeDir(stageName).catch((e: unknown) =>
    ctx.diagnostics.push({ stage: 'staging_cleanup', path: stageName, error: e }));
}

export interface RunCreateInstallTarget {
  id: string;
  absPath: string;
  kind: 'directory' | 'version_pool';
}

export async function runCreateInstall(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  opts: {
    skillName: string;
    srcAbs: string;
    snapshotParentAbs: string;
    targets: RunCreateInstallTarget[];
    pool: SkillPool;
    pinned: boolean;
    diagnostics: SkillInstallationDiagnostic[];
    audit: AuditLog;
    requestId: string;
  },
): Promise<{ operationId: string; sourceVersion?: string; targets: SkillInstallationTarget[] }> {
  const operationId = newShortUuid();
  const targets: SkillInstallationTarget[] = opts.targets.map(target => ({
    kind: target.kind,
    directory: target.absPath,
    state: 'pending',
  }));
  let sourceVersion: string | undefined;
  const ctx: InstallProtocolContext = {
    name: opts.skillName,
    requestId: opts.requestId,
    operationId,
    get sourceVersion(): string | undefined { return sourceVersion; },
    targets,
    diagnostics: opts.diagnostics,
    audit: opts.audit,
  };

  const present: string[] = [];
  for (const target of opts.targets) {
    const targetFs = deps.fsFactory(path.dirname(target.absPath));
    if (await targetFs.exists(path.basename(target.absPath))) present.push(target.absPath);
  }
  if (present.length > 0) {
    throw installationError(ctx, 'target_exists',
      `Skill install target already exists; install only creates (delete it first to replace): ${present.join(', ')}`,
      { evidence: present, targets });
  }

  const snapName = `${SKILL_SOURCE_SNAPSHOT_PREFIX}${operationId}`;
  const snapAbs = path.join(opts.snapshotParentAbs, snapName);
  let manifest: SkillSourceManifestEntry[];
  if (!opts.pinned) {
    manifest = await materializeSourceSnapshot(deps, opts.srcAbs, snapAbs, null, ctx);
  } else {
    let published;
    try {
      published = await opts.pool.readPublished(opts.skillName);
    } catch (error) {
      if (error instanceof SkillVersionError && error.kind === 'not_found') {
        throw installationError(ctx, 'source_version_unavailable',
          `Skill "${opts.skillName}" has no published source version`,
          { cause: error, evidence: error.evidence, targets });
      }
      throw error;
    }
    sourceVersion = published.sourceVersion;
    await opts.pool.exportPublished({ name: opts.skillName, version: sourceVersion, destination: snapAbs });
    manifest = computeSkillSourceManifest(deps.fsFactory(snapAbs));
  }
  emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_SOURCE_FIXED, {
    source: opts.srcAbs,
    source_version: sourceVersion ?? null,
    manifest_hash: sha256Hex(JSON.stringify(manifest)),
  });

  for (let index = 0; index < opts.targets.length; index++) {
    const target = opts.targets[index];
    try {
      if (target.kind === 'directory') {
        await createSkillDir(deps, snapAbs, target.absPath, manifest, operationId, ctx);
      } else {
        await opts.pool.createSkill({ name: opts.skillName, sourceDir: snapAbs, note: null });
      }
      targets[index] = { ...targets[index], state: 'published' };
      emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
        target: target.absPath,
        result: 'published',
      });
    } catch (error) {
      targets[index] = { ...targets[index], state: 'unknown' };
      emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_TARGET, {
        target: target.absPath,
        result: 'failed',
        error: formatErr(error),
      });
      if (error instanceof SkillInstallationError) {
        throw installationError(ctx, error.kind, error.message, {
          cause: error.cause ?? error,
          evidence: error.details.evidence.length > 0 ? error.details.evidence : [target.absPath],
          diagnostics: error.details.diagnostics,
          targets,
        });
      }
      const kind = error instanceof SkillVersionError && error.kind === 'already_exists'
        ? 'target_exists'
        : 'io_failed';
      throw installationError(ctx, kind,
        `Skill installation target "${target.absPath}" could not be created (${formatErr(error)})`,
        { cause: error, evidence: [target.absPath], targets });
    }
  }

  let cleanupResult: 'ok' | 'failed' = 'ok';
  try {
    await deps.fsFactory(opts.snapshotParentAbs).removeDir(snapName);
  } catch (error) { // silent: successful delivery is preserved and cleanup failure is diagnosed.
    cleanupResult = 'failed';
    opts.diagnostics.push({ stage: 'snapshot_cleanup', path: snapAbs, error });
  }
  emitInstallEvent(ctx, SKILL_AUDIT_EVENTS.INSTALL_CLEANUP, {
    resource: snapAbs,
    result: cleanupResult,
  });
  return { operationId, sourceVersion, targets };
}
