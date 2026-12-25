/**
 * Forum-level status aggregators — pure data views for `chestnut status` CLI.
 *
 * Phase 1478 — 重塑 `chestnut status` 从全量 claw dump 到 system + active claws
 * 聚合视图。aggregator 与现有 per-claw `aggregators.ts` 平行（per-claw 是 contract/
 * task/storage 业务层、本模块是进程层 + 全局活跃概览）。
 *
 * 设计原则：
 * - 全 pure / 0 side effect except FS reads
 * - 时间相关字段算成 elapsed ms（uptime、lastActivityAgo）让 view 自含 / formatter 0 时钟依赖
 * - 数据源解析失败折进 typed partial view / caller 决定如何呈现 / 不抛
 * - composite `computeForumStatusView` 接 deps 注入 ProcessManager / now /
 *   getProcessStartTimeFact，方便测试 + 与 CLI 命令解耦
 */

import type { FileSystem } from '../../foundation/fs/index.js';

import { decodeUtf8Bytes, formatErr } from '../../foundation/node-utils/index.js';
import { ProcessManager, describeLiveness } from '../../foundation/process-manager/index.js';
import {
  getCurrentProcessId,
  ProcessListUnavailable,
  type ProcessEvidence,
  type ProcessStartTimeFact,
  type ProcessStartTimeUnavailableReason,
} from '../../foundation/process-exec/index.js';
import { makeClawId, resolveChestnutRoot } from '../../foundation/claw-identity/index.js';
import { listAuditFiles } from '../../foundation/audit/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { createInboxReader } from '../../foundation/messaging/index.js';
import { STATUS_AUDIT_EVENTS } from './audit-events.js';
import {
  createInternalSystemMotionAccess,
  resolveClawDaemonDir,
  MOTION_CLAW_ID,
} from '../claw-topology/index.js';
import type { ClawTopology } from '../claw-topology/index.js';

// ── Views ───────────────────────────────────────────────────────────────────

export type ProcessUptimeUnavailableReason = ProcessStartTimeUnavailableReason
  | 'future_start_time'
  | 'clock_invalid';

export type ProcessUptimeView =
  | {
      kind: 'available';
      uptimeMs: number;
      precision: 'second';
      evidence: ProcessEvidence;
    }
  | {
      kind: 'unavailable';
      reason: ProcessUptimeUnavailableReason;
      evidence: ProcessEvidence;
    };

export interface SystemComponentView {
  alive: boolean;
  pid?: number;
  uptime?: ProcessUptimeView;
  inboxUnread?: number;
  reason: string;
  warning?: string;
}

export type ActiveClawView =
  | {
      status: 'ok';
      name: string;
      pid: number;
      uptime?: ProcessUptimeView;
      lastActivityAgoMs?: number;
      /**
       * phase 1759：activity 聚合 degraded 证据（STATUS-LAST-ACTIVITY-READ-FAILURE-SILENT）。
       * 仅当存在 audit 文件读取失败时非空；complete 时字段缺席。formatter/JSON caller
       * 以此区分「完整聚合」与「部分结果 + 失败证据」，不得压平为正常时间值。
       */
      lastActivityReadFailures?: ClawLastActivityReadFailure[];
      inboxUnread?: number;
    }
  | { status: 'error'; name: string; error: string };

interface OrphansView {
  watchdog: number[];
  daemon: number[];
  error?: string;
}

export interface ForumStatusView {
  timestamp: string;
  system: {
    watchdog: SystemComponentView;
    motion: SystemComponentView;
  };
  activeClaws: ActiveClawView[];
  totalClawCount: number;
  orphans: OrphansView;
}

// ── Pure helpers ────────────────────────────────────────────────────────────

/** Map the L1 start-time fact without interpreting OS text or reading a clock. */
export function mapProcessStartTimeToUptime(
  fact: ProcessStartTimeFact | undefined,
  nowMs: number,
): ProcessUptimeView | undefined {
  if (fact === undefined) return undefined;
  if (fact.kind === 'unavailable') {
    return { kind: 'unavailable', reason: fact.reason, evidence: fact.evidence };
  }
  if (!Number.isFinite(nowMs)) {
    return { kind: 'unavailable', reason: 'clock_invalid', evidence: fact.evidence };
  }
  const uptimeMs = nowMs - fact.startedAtMs;
  if (!Number.isFinite(uptimeMs) || uptimeMs < 0) {
    return { kind: 'unavailable', reason: 'future_start_time', evidence: fact.evidence };
  }
  return {
    kind: 'available',
    uptimeMs,
    precision: fact.precision,
    evidence: fact.evidence,
  };
}

/**
 * Count unread inbox messages for a claw (files in inbox/pending/).
 * Returns 0 when inbox dir does not exist.
 */
export async function computeClawInboxUnread(
  clawFs: FileSystem,
  audit: AuditLog,
  clawLabel: string,
): Promise<number | undefined> {
  try {
    const inboxReader = createInboxReader(clawFs, audit, '.');
    const peek = await inboxReader.peekPendingCount();
    if (peek.kind === 'unavailable') {
      audit.write(
        STATUS_AUDIT_EVENTS.INBOX_UNREAD_ERROR,
        `claw=${clawLabel}`,
        `stage=${peek.stage}`,
        `path=${peek.path}`,
        `error=${formatErr(peek.error)}`,
      );
      return undefined;
    }
    return peek.value;
  } catch (err) {
    audit.write(STATUS_AUDIT_EVENTS.INBOX_UNREAD_ERROR, `claw=${clawLabel}`, `error=${formatErr(err)}`);
    return undefined; // I/O error → unavailable
  }
}

/**
 * Read the last-activity timestamp from the claw's audit files tail.
 * Returns undefined when no audit files exist, all are empty, or last lines
 * are unparseable.
 *
 * Phase 172: multi-file aware — reads all audit files (audit.tsv + tick.tsv +
 * viewport.tsv) and takes the max timestamp across all tails. This fixes the
 * drift where tick/viewport activity was routed to separate files in phase 159
 * but last-activity only checked audit.tsv.
 *
 * Implementation: reads up to last 8KB per file (single tail window — enough
 * for any reasonable single audit row, ISO ts is ~30 chars). Audit row format:
 *   <ISO-timestamp>\tseq=N\t<type>\t<cols>...\n
 */
const AUDIT_TAIL_WINDOW_BYTES = 8 * 1024;

/**
 * phase 1759 冻结的最小 discriminated result（STATUS-LAST-ACTIVITY-READ-FAILURE-SILENT）：
 * - `complete`：全部可读 audit 文件成功处理（agoMs 可 undefined = 正常无活动/不可解析）；
 * - `degraded`：至少一个文件 existsSync/statSync/readBytesSync 抛错，携带可选部分
 *   agoMs 与非空、逐文件 failure evidence。
 * 文件不存在/为空/时间戳不可解析仍是正常无活动，不归入读取故障。
 */
export interface ClawLastActivityReadFailure {
  file: string;
  error: string;
}

export type ClawLastActivityResult =
  | { kind: 'complete'; agoMs: number | undefined }
  | { kind: 'degraded'; agoMs: number | undefined; failures: ClawLastActivityReadFailure[] };

export function computeClawLastActivityAgoMs(clawFs: FileSystem, now: number): ClawLastActivityResult {
  const files = listAuditFiles(clawFs, '.');
  if (files.length === 0) return { kind: 'complete', agoMs: undefined };

  let maxTs: number | undefined;
  const failures: ClawLastActivityReadFailure[] = [];

  for (const file of files) {
    try {
      if (!clawFs.existsSync(file.path)) continue;
      const size = clawFs.statSync(file.path).size;
      if (size === 0) continue;

      const start = Math.max(0, size - AUDIT_TAIL_WINDOW_BYTES);
      const tail = clawFs.readBytesSync(file.path, start, size);

      const text = decodeUtf8Bytes(tail);
      // Strip trailing newline so the last meaningful row is the final non-empty line
      const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
      const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1);
      if (lastLine === '') continue;

      const tabIdx = lastLine.indexOf('\t');
      const tsRaw = tabIdx === -1 ? lastLine : lastLine.slice(0, tabIdx);
      const ts = Date.parse(tsRaw);
      if (Number.isNaN(ts)) continue;
      if (maxTs === undefined || ts > maxTs) {
        maxTs = ts;
      }
    } catch (err) {
      // phase 1759: 单文件读取失败不再静默 — 折进 failures 证据、由 result discriminant 显式交付
      failures.push({ file: file.path, error: formatErr(err) });
    }
  }

  const agoMs = maxTs === undefined ? undefined : Math.max(0, now - maxTs);
  if (failures.length > 0) {
    return { kind: 'degraded', agoMs, failures };
  }
  return { kind: 'complete', agoMs };
}

// ── Composite view builder ──────────────────────────────────────────────────

export interface ForumStatusDeps {
  fsFactory: (baseDir: string) => FileSystem;
  // phase 1760: 未使用的 workspace-root 必填字段已删除
  // （STATUS-FORUM-UNUSED-BASEDIR-COUPLING）；调用方仍各自持有自己所需的 root 路径。
  /** phase 259: caller (装配期) 注入的 claw topology */
  clawTopology: ClawTopology;
  motionDir: string; // .chestnut/motion (for motion-side inbox)
  pm: ProcessManager;
  now: () => number;
  getProcessStartTimeFact: (pid: number) => ProcessStartTimeFact;
  audit: AuditLog;
  watchdog: {
    pid: number | undefined;
    alive: boolean;
    entryPath: string;
  };
  daemonEntryPath: string;
}

function auditUnavailableUptime(
  audit: AuditLog,
  component: string,
  pid: number | undefined,
  uptime: ProcessUptimeView | undefined,
): void {
  if (uptime?.kind !== 'unavailable' || pid === undefined) return;
  audit.write(
    STATUS_AUDIT_EVENTS.FORUM_UPTIME_UNAVAILABLE,
    `component=${component}`,
    `pid=${pid}`,
    `reason=${uptime.reason}`,
    `evidence=${JSON.stringify(uptime.evidence)}`,
  );
}

export async function computeForumStatusView(deps: ForumStatusDeps): Promise<ForumStatusView> {
  const nowMs = deps.now();
  const timestamp = new Date(nowMs).toISOString();

  // ── System: watchdog ──
  const watchdog: SystemComponentView = {
    alive: deps.watchdog.alive,
    pid: deps.watchdog.pid,
    reason: deps.watchdog.alive ? 'alive' : 'stopped',
    uptime:
      deps.watchdog.alive && deps.watchdog.pid !== undefined
        ? mapProcessStartTimeToUptime(deps.getProcessStartTimeFact(deps.watchdog.pid), nowMs)
        : undefined,
  };

  // ── System: motion ──
  const chestnutRoot = resolveChestnutRoot(deps.motionDir, true);
  // phase 1773: liveness discriminant；probe_unavailable/malformed 不伪装 alive
  const motionLiveness = deps.pm.liveness(resolveClawDaemonDir(chestnutRoot, 
    MOTION_CLAW_ID,
    createInternalSystemMotionAccess('read'),
  ));
  const motionAlive = motionLiveness.kind === 'alive';
  // pid evidence：alive/dead/probe_unavailable 携带 pid（dead 亦计入 trackedPids，同旧行为）
  const motionPid = motionLiveness.kind === 'absent' || motionLiveness.kind === 'malformed'
    ? undefined
    : motionLiveness.pid;
  const motionFs = deps.fsFactory(deps.motionDir);
  const motion: SystemComponentView = {
    alive: motionAlive,
    pid: motionPid,
    reason: describeLiveness(motionLiveness),
    uptime:
      motionAlive && motionPid !== undefined
        ? mapProcessStartTimeToUptime(deps.getProcessStartTimeFact(motionPid), nowMs)
        : undefined,
    inboxUnread: motionAlive ? await computeClawInboxUnread(motionFs, deps.audit, MOTION_CLAW_ID) : undefined,
  };

  // ── Active claws ──
  const activeClaws: ActiveClawView[] = [];
  let totalClawCount = 0;
  const trackedPids: number[] = [];
  if (motionPid !== undefined) trackedPids.push(motionPid);

  const allClawIds = deps.clawTopology.enumerate().filter(id => id !== MOTION_CLAW_ID);
  totalClawCount = allClawIds.length;

  for (const clawId of allClawIds) {
    try {
      const s = deps.pm.liveness(resolveClawDaemonDir(chestnutRoot, makeClawId(clawId)));
      if (s.kind !== 'alive') continue;
      trackedPids.push(s.pid);
      const location = deps.clawTopology.resolve(makeClawId(clawId));
      if (location.kind !== 'local') continue;
      const clawFs = deps.fsFactory(location.clawDir);
      // phase 1759: activity discriminant 透传进 view（degraded 证据不压平）
      const activity = computeClawLastActivityAgoMs(clawFs, nowMs);
      activeClaws.push({
        status: 'ok',
        name: clawId,
        pid: s.pid,
        uptime: mapProcessStartTimeToUptime(deps.getProcessStartTimeFact(s.pid), nowMs),
        lastActivityAgoMs: activity.agoMs,
        ...(activity.kind === 'degraded' ? { lastActivityReadFailures: activity.failures } : {}),
        inboxUnread: await computeClawInboxUnread(clawFs, deps.audit, clawId),
      });
    } catch (err) {
      activeClaws.push({
        status: 'error',
        name: clawId,
        error: formatErr(err),
      });
    }
  }

  // ── Orphans ──
  const orphans = computeOrphans(deps.pm, deps.watchdog.entryPath, deps.daemonEntryPath, {
    watchdog: deps.watchdog.pid,
    trackedPids,
  });

  // phase 1761: 聚合完成/降级观察动作归 StatusService owner
  // （STATUS-AUDIT-TRIGGER-SEMANTICS-IN-CLI）——CLI 不再依据 view variant 触发 L5 事件。
  // audit.write 失败向上传播、由调用方观察（owner 不静默吞没写入故障）。
  const okCount = activeClaws.filter(c => c.status === 'ok').length;
  deps.audit.write(STATUS_AUDIT_EVENTS.FORUM_STATUS, `claws=${okCount}`, `total=${totalClawCount}`);
  auditUnavailableUptime(deps.audit, 'watchdog', watchdog.pid, watchdog.uptime);
  auditUnavailableUptime(deps.audit, MOTION_CLAW_ID, motion.pid, motion.uptime);
  for (const c of activeClaws) {
    if (c.status === 'ok') auditUnavailableUptime(deps.audit, c.name, c.pid, c.uptime);
  }
  for (const c of activeClaws) {
    if (c.status === 'error') {
      deps.audit.write(STATUS_AUDIT_EVENTS.FORUM_CLAW_ERROR, `claw=${c.name}`, `error=${c.error}`);
    }
  }
  if (orphans.error) {
    deps.audit.write(STATUS_AUDIT_EVENTS.FORUM_ORPHAN_ERROR, `error=${orphans.error}`);
  }

  return {
    timestamp,
    system: { watchdog, motion },
    activeClaws,
    totalClawCount,
    orphans,
  };
}

export function computeOrphans(
  pm: ProcessManager,
  watchdogEntry: string,
  daemonEntry: string,
  exclude: { watchdog: number | undefined; trackedPids: number[] },
): OrphansView {
  try {
    const wdOrphans = findOrphansInternal(pm, watchdogEntry, [exclude.watchdog]);
    const daemonOrphans = findOrphansInternal(pm, daemonEntry, exclude.trackedPids);
    return { watchdog: wdOrphans, daemon: daemonOrphans };
  } catch (err) {
    if (err instanceof ProcessListUnavailable) {
      return { watchdog: [], daemon: [], error: 'process list unavailable' };
    }
    throw err;
  }
}

function findOrphansInternal(
  pm: ProcessManager,
  entryPath: string,
  excludePids: (number | undefined)[],
): number[] {
  const validExcludes = excludePids.filter((p): p is number => typeof p === 'number');
  return pm.findProcessesSyncForCli(entryPath).filter(p => !validExcludes.includes(p) && p !== getCurrentProcessId());
}

/**
 * Find orphan process PIDs matching `entryPath`, excluding `excludePids` and
 * the current process. Returns [] gracefully on ProcessListUnavailable.
 */
export function findOrphans(
  pm: ProcessManager,
  entryPath: string,
  excludePids: (number | undefined)[],
): number[] {
  try {
    return findOrphansInternal(pm, entryPath, excludePids);
  } catch (err) {
    if (err instanceof ProcessListUnavailable) return [];
    throw err;
  }
}
