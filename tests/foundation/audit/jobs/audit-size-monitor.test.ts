/**
 * Phase 8 — audit-size-monitor viewport stream injection 反向测试
 * Phase 1242 Step A: 测试归位 foundation/audit/jobs（monitor capability 不再依赖 Cron）
 * Phase 1288 Step D: 三段常驻观察收口（legacyAuditPath 必填）+ 验收矩阵
 *
 * (1) under threshold 不 emit
 * (2) over warn → emit THRESHOLD_EXCEEDED level=warn + streamLog dev_warning
 * (3) over critical → emit critical + streamLog dev_warning level=critical
 * (4) file 不存在不 emit CHECK_FAILED（α-1 helper 复用；缺段是合法状态）
 * (5) dedup: same level 二次跑不 re-fire；level 升级 (warn→critical) re-fire
 * Step D 矩阵（根级新旧两段均可观察）：
 * (6) 仅 legacy 超阈值 → 只 emit legacy 段
 * (7) 仅新段超阈值 → 只 emit new 段
 * (8) 并存 → 三段各自 emit
 * (9) legacy 段 stat 失败（非 FNF）→ CHECK_FAILED 逐段分型、其他段照常观察（不当整体空）
 * (10) legacy 段缺失（FNF）→ 合法跳过、不 emit CHECK_FAILED
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  runAuditSizeMonitor,
  __resetAuditSizeMonitorState,
} from '../../../../src/foundation/audit/jobs/audit-size-monitor.js';
import { FileNotFoundError } from '../../../../src/foundation/fs/types.js';
import type { FileSystem, FileStatOptions, StatInfo } from '../../../../src/foundation/fs/types.js';
import { AUDIT_SIZE_MONITOR_AUDIT_EVENTS } from '../../../../src/foundation/audit/jobs/audit-size-monitor-audit-events.js';
import { createAuditWriter } from '../../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../../src/foundation/audit/reader.js';
import type { ConfirmedAuditLog } from '../../../../src/foundation/audit/types.js';
import { createNoFsyncFileSystem } from '../../../utils/no-fsync-fs.js';
import { createTrackedTempDir, cleanupTempDir } from '../../../utils/temp.js';

const PRIMARY = '/tmp/test/motion/audit.tsv';      // motion scope（保持原值、零迁移）
const SECONDARY = '/tmp/test/audit/audit.tsv';     // 根审计新段（AUDIT_PATHS.audit）
const LEGACY = '/tmp/test/audit.tsv';              // 根审计 legacy 段（只读观察）

const WARN = 600 * 1024 * 1024;
const CRITICAL = 1200 * 1024 * 1024;
const UNDER = 100 * 1024 * 1024;
const AUDIT_FILE = 'monitor-audit.tsv';

let tempDir: string;
let auditFs: FileSystem;
let audit: ConfirmedAuditLog;

beforeEach(async () => {
  __resetAuditSizeMonitorState();
  tempDir = await createTrackedTempDir('phase2460-audit-size-monitor-');
  auditFs = createNoFsyncFileSystem(tempDir);
  audit = createAuditWriter(auditFs, AUDIT_FILE, null);
});

afterEach(async () => {
  const disposal = audit.disposeWithOutcome();
  expect(disposal.observations.every(o => o.kind === 'completed')).toBe(true);
  await cleanupTempDir(tempDir);
});

/** 从真实落盘的审计文件读回 [type, ...cols]。 */
async function readEvents(): Promise<Array<[string, ...string[]]>> {
  const reader = createAuditReader(auditFs, AUDIT_FILE);
  try {
    const out: Array<[string, ...string[]]> = [];
    for await (const rec of reader.read()) {
      out.push([rec.type, ...rec.cols]);
    }
    return out;
  } finally {
    reader.close();
  }
}

/**
 * 包裹真实 FileSystem 的薄 statSync 装饰器：仅拦截被测三段目标路径的体积/错误，
 * 其余调用直通真实 auditFs，并记录各目标路径命中次数。
 */
function wrapStatFs(
  baseFs: FileSystem,
  sizes: Record<string, number> = {},
  errors: Record<string, unknown> = {},
): { fs: FileSystem; hits: Record<string, number> } {
  const hits: Record<string, number> = { [PRIMARY]: 0, [SECONDARY]: 0, [LEGACY]: 0 };
  const watched = new Set([PRIMARY, SECONDARY, LEGACY]);
  const statSync = (p: string, options?: FileStatOptions): StatInfo => {
    if (watched.has(p)) {
      hits[p] = (hits[p] ?? 0) + 1;
      if (p in errors) throw errors[p];
      if (p in sizes) {
        return {
          size: sizes[p]!,
          mtime: new Date(),
          ctime: new Date(),
          isDirectory: false,
          isFile: true,
          mode: 0o644,
        };
      }
      throw new FileNotFoundError(p);
    }
    return baseFs.statSync(p, options);
  };
  const fs = new Proxy(baseFs, {
    get(target, prop, receiver) {
      if (prop === 'statSync') return statSync;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { fs, hits };
}

function runAll(fs: FileSystem, streamLog?: { write(event: Record<string, unknown>): void }) {
  return runAuditSizeMonitor({
    fs, audit,
    primaryAuditPath: PRIMARY,
    secondaryAuditPath: SECONDARY,
    legacyAuditPath: LEGACY,
    streamLog,
    streamEventType: 'system_notify',
  });
}

describe('phase 8 — audit-size-monitor viewport stream', () => {
  // @verifies AuditLog-SIZE-MONITOR
  it('under threshold → 0 emit', async () => {
    const streamLog = { write: vi.fn() };
    const { fs, hits } = wrapStatFs(auditFs, { [PRIMARY]: UNDER, [SECONDARY]: UNDER, [LEGACY]: UNDER });
    await runAll(fs, streamLog);
    expect(await readEvents()).toHaveLength(0);
    expect(streamLog.write).not.toHaveBeenCalled();
    expect(hits[PRIMARY]).toBeGreaterThan(0);
    expect(hits[SECONDARY]).toBeGreaterThan(0);
    expect(hits[LEGACY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('over warn (600 MB) → THRESHOLD_EXCEEDED level=warn + streamLog dev_warning', async () => {
    const streamLog = { write: vi.fn() };
    const { fs, hits } = wrapStatFs(auditFs, { [PRIMARY]: WARN, [SECONDARY]: WARN, [LEGACY]: WARN });
    await runAll(fs, streamLog);
    const events = await readEvents();
    expect(events).toHaveLength(3);
    expect(events[0]![0]).toBe(AUDIT_SIZE_MONITOR_AUDIT_EVENTS.THRESHOLD_EXCEEDED);
    expect(events[0]).toContain('level=warn');
    expect(streamLog.write).toHaveBeenCalledTimes(3);
    expect(streamLog.write).toHaveBeenCalledWith(expect.objectContaining({
      type: 'system_notify',
      subtype: 'dev_warning',
      kind: 'audit_size',
      level: 'warn',
    }));
    expect(hits[PRIMARY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('over critical (1.2 GB) → critical + streamLog dev_warning level=critical', async () => {
    const streamLog = { write: vi.fn() };
    const { fs, hits } = wrapStatFs(auditFs, { [PRIMARY]: CRITICAL, [SECONDARY]: CRITICAL, [LEGACY]: CRITICAL });
    await runAll(fs, streamLog);
    const events = await readEvents();
    expect(events).toHaveLength(3);
    expect(events[0]).toContain('level=critical');
    expect(streamLog.write).toHaveBeenCalledTimes(3);
    expect(streamLog.write).toHaveBeenCalledWith(expect.objectContaining({
      level: 'critical',
    }));
    expect(hits[PRIMARY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('file not found → 0 emit CHECK_FAILED', async () => {
    const { fs, hits } = wrapStatFs(auditFs);
    await runAll(fs);
    expect(await readEvents()).toHaveLength(0);
    expect(hits[LEGACY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('dedup: same level 二次跑不 re-fire；warn→critical 升级 re-fire', async () => {
    const streamLog = { write: vi.fn() };
    const warnStat = wrapStatFs(auditFs, { [PRIMARY]: WARN, [SECONDARY]: WARN, [LEGACY]: WARN });
    await runAll(warnStat.fs, streamLog);
    expect(streamLog.write).toHaveBeenCalledTimes(3); // primary + secondary + legacy warn
    // phase 1322: audit 侧同款翻转写（进入超阈值各写 1 条）
    expect(await readEvents()).toHaveLength(3);

    // 同 level 二次跑 → 0 新 write（audit + streamLog 双侧）
    await runAll(warnStat.fs, streamLog);
    expect(streamLog.write).toHaveBeenCalledTimes(3);
    expect(await readEvents()).toHaveLength(3);

    // 升级 warn → critical → 双侧 re-fire
    const critStat = wrapStatFs(auditFs, { [PRIMARY]: CRITICAL, [SECONDARY]: CRITICAL, [LEGACY]: CRITICAL });
    await runAll(critStat.fs, streamLog);
    const events = await readEvents();
    expect(streamLog.write).toHaveBeenCalledTimes(6); // +3 critical
    expect(events).toHaveLength(6);
    expect(events.slice(3).every(e => e.includes('level=critical'))).toBe(true);
    expect(warnStat.hits[PRIMARY]).toBeGreaterThan(0);
    expect(critStat.hits[PRIMARY]).toBeGreaterThan(0);
  });
});

describe('phase 1288 Step D — 根级新旧两段常驻观察矩阵', () => {
  // @verifies AuditLog-SIZE-MONITOR
  it('仅 legacy 超阈值 → 只 emit legacy 段（motion/new 缺段合法跳过）', async () => {
    const streamLog = { write: vi.fn() };
    const { fs, hits } = wrapStatFs(auditFs, { [LEGACY]: WARN });
    await runAll(fs, streamLog);
    const events = await readEvents();
    expect(events).toHaveLength(1);
    expect(events[0]![0]).toBe(AUDIT_SIZE_MONITOR_AUDIT_EVENTS.THRESHOLD_EXCEEDED);
    expect(events[0]).toContain(`path=${LEGACY}`);
    expect(events[0]).toContain('level=warn');
    expect(streamLog.write).toHaveBeenCalledTimes(1);
    expect(streamLog.write).toHaveBeenCalledWith(expect.objectContaining({ path: LEGACY }));
    expect(hits[LEGACY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('仅新段超阈值 → 只 emit new 段', async () => {
    const { fs, hits } = wrapStatFs(auditFs, { [SECONDARY]: WARN });
    await runAll(fs);
    const events = await readEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toContain(`path=${SECONDARY}`);
    expect(hits[SECONDARY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('并存：motion + 新 + legacy 三段各自独立 emit、路径分型', async () => {
    const { fs, hits } = wrapStatFs(auditFs, { [PRIMARY]: WARN, [SECONDARY]: CRITICAL, [LEGACY]: WARN });
    await runAll(fs);
    const events = await readEvents();
    expect(events).toHaveLength(3);
    const byPath = new Map(events.map((e) => [e[1], e]));
    expect(byPath.get(`path=${PRIMARY}`)).toContain('level=warn');
    expect(byPath.get(`path=${SECONDARY}`)).toContain('level=critical');
    expect(byPath.get(`path=${LEGACY}`)).toContain('level=warn');
    expect(hits[PRIMARY]).toBeGreaterThan(0);
    expect(hits[SECONDARY]).toBeGreaterThan(0);
    expect(hits[LEGACY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('legacy 段 stat 失败（非 FNF）→ CHECK_FAILED 逐段分型、其他段照常观察（不当整体空）', async () => {
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' });
    const { fs, hits } = wrapStatFs(auditFs, { [SECONDARY]: WARN }, { [LEGACY]: eacces });
    await runAll(fs);

    const events = await readEvents();
    expect(events).toHaveLength(2);
    const exceeded = events.find((e) => e[0] === AUDIT_SIZE_MONITOR_AUDIT_EVENTS.THRESHOLD_EXCEEDED);
    const failed = events.find((e) => e[0] === AUDIT_SIZE_MONITOR_AUDIT_EVENTS.CHECK_FAILED);
    expect(exceeded).toContain(`path=${SECONDARY}`);
    expect(failed).toContain(`path=${LEGACY}`);
    expect(failed).toContain('code=EACCES');
    expect(hits[LEGACY]).toBeGreaterThan(0);
    expect(hits[SECONDARY]).toBeGreaterThan(0);
  });

  // @verifies AuditLog-SIZE-MONITOR
  it('legacy 段缺失（FNF）→ 合法跳过、不 emit CHECK_FAILED；新段照常观察', async () => {
    const { fs, hits } = wrapStatFs(auditFs, { [SECONDARY]: UNDER });
    await runAll(fs);
    expect(await readEvents()).toHaveLength(0);
    expect(hits[LEGACY]).toBeGreaterThan(0);
    expect(hits[SECONDARY]).toBeGreaterThan(0);
  });
});
