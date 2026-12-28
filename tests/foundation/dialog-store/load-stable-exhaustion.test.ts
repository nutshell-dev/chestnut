import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DialogStore } from '../../../src/foundation/dialog-store/store.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
import { DIALOG_AUDIT_EVENTS } from '../../../src/foundation/dialog-store/audit-events.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

/**
 * phase 1816 (load-stable-exhaustion-downgrades):
 * loadStable / loadStableTurnBoundary mtime 一致性重试耗尽时必须返回显式
 * unstable 分支（attempts 证据 + session null），不再退回普通 load() 伪装成功。
 */

const MTIME_STEP_MS = 60_000;
type AuditEventTuple = [string, ...string[]];

async function readAuditTuples(auditFs: FileSystem): Promise<AuditEventTuple[]> {
  const reader = createAuditReader(auditFs, 'audit.tsv');
  try {
    const events: AuditEventTuple[] = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  } finally {
    reader.close();
  }
}

/** stat 每次返回递增 mtime —— 一致性检查永远不满足 → 必然耗尽 */
class UnstableStatFs extends NodeFileSystem {
  private tick = 0;
  override async stat(path: string) {
    const s = await super.stat(path);
    this.tick += 1;
    return { ...s, mtime: new Date(s.mtime.getTime() + this.tick * MTIME_STEP_MS) };
  }
}

/** 仅首次重试窗口内 statBefore/statAfter 不一致，随后恢复真实 mtime —— 第二次稳定重试应成功 */
class TransientStatGlitchFs extends NodeFileSystem {
  private currentStats = 0;
  override async stat(path: string) {
    const s = await super.stat(path);
    if (path.endsWith('current.json')) {
      this.currentStats += 1;
      if (this.currentStats === 2) {
        return { ...s, mtime: new Date(s.mtime.getTime() + MTIME_STEP_MS) };
      }
    }
    return s;
  }
}

describe('phase 1816 loadStable 重试耗尽治理', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  const filename = 'current.json';
  const clawId = 'test-claw';

  const snapshot = {
    systemPrompt: 'sys',
    messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }],
    toolsForLLM: [],
  };

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('chestnut-dialog-data-');
    auditDir = await createTrackedTempDir('chestnut-dialog-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    // 先落一份合法 current.json，让耗尽路径走「stat 不一致」而非 cold-start
    await new DialogStore(fs, '', audit, filename, clawId).save(snapshot);
  });
  afterEach(async () => {
    const outcome = await audit.disposeWithOutcome();
    expect(outcome.observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(dataDir);
    await cleanupTempDir(auditDir);
  });

  it('耗尽返回 unstable（attempts 证据 + session null）且不调用兜底 load', async () => {
    // @verifies DialogStore-STABLE-READ
    const store = new DialogStore(new UnstableStatFs({ baseDir: dataDir }), '', audit, filename, clawId);
    const loadSpy = vi.spyOn(store, 'load');

    const maxRetries = 1;
    const result = await store.loadStable(maxRetries);

    expect(result).toEqual({ source: 'unstable', attempts: maxRetries + 1, session: null });
    // 每次 attempt 恰好调用一次 load，耗尽后不再多调一次兜底 load()
    expect(loadSpy).toHaveBeenCalledTimes(maxRetries + 1);
    // 既有 CORRUPTED audit 证据保留，且恰好一条
    const events = await readAuditTuples(auditFs);
    const corrupted = events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.CORRUPTED);
    expect(corrupted).toEqual([
      [DIALOG_AUDIT_EVENTS.CORRUPTED, 'file=current.json', `reason=load_stable_exhausted_after_${maxRetries}_retries`],
    ]);
  });

  it('loadStableTurnBoundary 耗尽直通 unstable，不进入截断逻辑', async () => {
    // @verifies DialogStore-STABLE-READ
    const store = new DialogStore(new UnstableStatFs({ baseDir: dataDir }), '', audit, filename, clawId);

    const result = await store.loadStableTurnBoundary(1);

    expect(result.source).toBe('unstable');
    if (result.source === 'unstable') {
      expect(result.attempts).toBe(2);
      expect(result.session).toBeNull();
    }
    const events = await readAuditTuples(auditFs);
    expect(events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.TURN_BOUNDARY_TRUNCATED)).toEqual([]);
  });

  it('stat 一致时正常返回 current（稳定路径回归）', async () => {
    // @verifies DialogStore-STABLE-READ
    const store = new DialogStore(fs, '', audit, filename, clawId);
    const result = await store.loadStable();
    expect(result.source).toBe('current');
    if (result.source === 'current') {
      expect(result.session.messages.length).toBe(1);
    }
  });

  it('首次 stat 变化后第二次稳定重试成功返回 current，且不写 CORRUPTED', async () => {
    // @verifies DialogStore-STABLE-READ
    const store = new DialogStore(new TransientStatGlitchFs({ baseDir: dataDir }), '', audit, filename, clawId);
    const loadSpy = vi.spyOn(store, 'load');

    const result = await store.loadStable(1);

    expect(result.source).toBe('current');
    if (result.source === 'current') {
      expect(result.session.messages).toHaveLength(1);
    }
    expect(loadSpy).toHaveBeenCalledTimes(2);
    const events = await readAuditTuples(auditFs);
    expect(events.filter(e => e[0] === DIALOG_AUDIT_EVENTS.CORRUPTED)).toEqual([]);
  });
});
