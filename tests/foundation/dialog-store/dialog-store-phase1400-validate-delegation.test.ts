/**
 * phase 1400 — `validateSession` 委托共享归一实现行为等价 reverse test
 *
 * 报告项：M-02 `validateSession` 与独立校验函数重复代码（违 DRY）
 * fix：private `validateSession(data)` → 委托 validate.ts 共享归一实现
 * phase 1850 Step F：公开入口统一为 `parseSessionData` 结果协议，直接路径对照改走新入口
 *
 * 覆盖 5 路：
 * (i) 完整 valid input
 * (ii) version future（> 2 → rejected / VERSION_UNKNOWN audit + corrupted 路径）
 * (ii-b) version invalid（< 1 → 回落 2 + INVARIANT_FAILED audit）
 * (iii) messages 含 invalid entry → filter + INVARIANT_FAILED audit
 * (iv) data.clawId undefined + this.clawId 给值 → fallback 走 this.clawId
 * (v) data.clawId 给值 + this.clawId undefined → data.clawId 不被 fallback 覆盖
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DialogStore } from '../../../src/foundation/dialog-store/store.js';
import { parseSessionData } from '../../../src/foundation/dialog-store/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createAuditReader } from '../../../src/foundation/audit/reader.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';
import { DIALOG_AUDIT_EVENTS } from '../../../src/foundation/dialog-store/audit-events.js';
import type { SessionData } from '../../../src/foundation/dialog-store/types.js';

const filename = 'current.json';

type AuditEventTuple = [string, ...string[]];

async function readAuditTuples(fsImpl: FileSystem): Promise<AuditEventTuple[]> {
  const reader = createAuditReader(fsImpl, 'audit.tsv');
  try {
    const events: AuditEventTuple[] = [];
    for await (const rec of reader.read()) events.push([rec.type, ...rec.cols]);
    return events;
  } finally {
    reader.close();
  }
}

async function loadViaStore(
  fsImpl: FileSystem,
  auditSink: ReturnType<typeof createAuditWriter>,
  raw: unknown,
  clawId: string | undefined,
) {
  await fsImpl.writeAtomic(filename, JSON.stringify(raw));
  const store = new DialogStore(fsImpl, '', auditSink, filename, clawId);
  const result = await store.load();
  if (result.source === 'io_error') throw new Error(result.error);
  return { session: result.session, auditWrites: await readAuditTuples(fsImpl) };
}

function eventName(e: AuditEventTuple): string {
  return e[0];
}
function eventPayload(e: AuditEventTuple): string[] {
  return e.slice(1);
}

describe('phase 1400 — validateSession delegates to the shared normalization (M-02 DRY fix)', () => {
  let tempDir: string;
  let io: FileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    tempDir = await createTempDir();
    io = createNoFsyncFileSystem(tempDir);
    audit = createAuditWriter(io, 'audit.tsv', null);
  });

  afterEach(async () => {
    expect(audit.disposeWithOutcome().observations.every(o => o.kind === 'completed')).toBe(true);
    await cleanupTempDir(tempDir);
  });

  it('(i) 完整 valid input — load 与 parseSessionData 直接调用结果同 shape', async () => {
    // @verifies DialogStore-VERSION-MIGRATION
    const raw: SessionData = {
      version: 2,
      clawId: 'c1',
      createdAt: '2026-05-29T00:00:00Z',
      updatedAt: '2026-05-29T00:00:00Z',
      systemPrompt: 'sp',
      messages: [{ role: 'user', content: 'hi' }],
      toolsForLLM: [],
    };
    const { session } = await loadViaStore(io, audit, raw, 'c1');
    const directOutcome = parseSessionData(structuredClone(raw), filename, audit, 'c1');
    if (directOutcome.kind !== 'ok') throw new Error('expected ok outcome');
    const direct = directOutcome.session;
    expect(session.version).toBe(2);
    expect(session.clawId).toBe('c1');
    expect(session.systemPrompt).toBe('sp');
    expect(session.messages).toEqual([{ role: 'user', content: 'hi' }]);
    expect(session.toolsForLLM).toEqual([]);
    expect(session.messages).toEqual(direct.messages);
    expect(session.systemPrompt).toEqual(direct.systemPrompt);
    expect(session.toolsForLLM).toEqual(direct.toolsForLLM);
    expect(session.clawId).toEqual(direct.clawId);
  });

  it('(ii) version invalid (=999, detect 拦截 → corrupted 路径) — load fallback cold start', async () => {
    // @verifies DialogStore-VERSION-MIGRATION
    const raw = {
      version: 999,
      clawId: 'c1',
      createdAt: '2026-05-29T00:00:00Z',
      updatedAt: '2026-05-29T00:00:00Z',
      systemPrompt: '',
      messages: [],
      toolsForLLM: [],
    };
    const { session, auditWrites } = await loadViaStore(io, audit, raw, 'c1');
    expect(session.version).toBe(2);
    expect(session.messages).toEqual([]);
    expect(auditWrites.some((e) => eventName(e) === DIALOG_AUDIT_EVENTS.VERSION_UNKNOWN)).toBe(true);
    const directOutcome = parseSessionData(structuredClone(raw), filename, audit, 'c1');
    expect(directOutcome).toEqual({ kind: 'rejected', reason: 'future_version' });
  });

  it('(ii-b) version invalid (=0 < 1) — parseSessionData 直接路径 fallback 2 + INVARIANT_FAILED', async () => {
    // @verifies DialogStore-VERSION-MIGRATION
    const raw = {
      version: 0,
      clawId: 'c1',
      createdAt: '2026-05-29T00:00:00Z',
      updatedAt: '2026-05-29T00:00:00Z',
      systemPrompt: '',
      messages: [],
      toolsForLLM: [],
    } as unknown as SessionData;
    const outcome = parseSessionData(raw, filename, audit, undefined);
    if (outcome.kind !== 'ok') throw new Error('expected ok outcome');
    expect(outcome.session.version).toBe(2);
    const events = await readAuditTuples(io);
    const invariantEvents = events.filter((e) => eventName(e) === DIALOG_AUDIT_EVENTS.INVARIANT_FAILED);
    expect(invariantEvents).toEqual([[
      DIALOG_AUDIT_EVENTS.INVARIANT_FAILED, 'field=version', 'got=0', 'fallback=2',
    ]]);
    expect(
      invariantEvents.some((e) => eventPayload(e).some((p) => p.includes('field=version'))),
    ).toBe(true);
  });

  it('(iii) messages 含 invalid entry → filter + INVARIANT_FAILED', async () => {
    // @verifies DialogStore-VERSION-MIGRATION
    const raw = {
      version: 2,
      clawId: 'c1',
      createdAt: '2026-05-29T00:00:00Z',
      updatedAt: '2026-05-29T00:00:00Z',
      systemPrompt: '',
      messages: [
        { role: 'user', content: 'ok' },
        null,
        'not-an-object',
        { role: 'assistant', content: 'also-ok' },
      ],
      toolsForLLM: [],
    };
    const { session, auditWrites } = await loadViaStore(io, audit, raw, 'c1');
    expect(session.messages.length).toBe(2);
    expect((session.messages[0] as { role: string }).role).toBe('user');
    expect((session.messages[1] as { role: string }).role).toBe('assistant');
    const invariantEvents = auditWrites.filter((e) => eventName(e) === DIALOG_AUDIT_EVENTS.INVARIANT_FAILED);
    expect(invariantEvents.length).toBeGreaterThanOrEqual(2);
    expect(
      invariantEvents.some((e) => eventPayload(e).some((p) => p.includes('field=messages.entry'))),
    ).toBe(true);
  });

  it('(iv) data.clawId undefined + this.clawId 给值 → fallback 走 this.clawId', async () => {
    // @verifies DialogStore-VERSION-MIGRATION
    const raw = {
      version: 2,
      // clawId 故意省略
      createdAt: '2026-05-29T00:00:00Z',
      updatedAt: '2026-05-29T00:00:00Z',
      systemPrompt: '',
      messages: [],
      toolsForLLM: [],
    };
    const { session } = await loadViaStore(io, audit, raw, 'ctor-claw');
    expect(session.clawId).toBe('ctor-claw');
  });

  it('(v) data.clawId 给值 → 不被 fallback 覆盖（even if this.clawId 不同）', async () => {
    // @verifies DialogStore-VERSION-MIGRATION
    const raw = {
      version: 2,
      clawId: 'data-claw',
      createdAt: '2026-05-29T00:00:00Z',
      updatedAt: '2026-05-29T00:00:00Z',
      systemPrompt: '',
      messages: [],
      toolsForLLM: [],
    };
    const { session } = await loadViaStore(io, audit, raw, 'ctor-claw');
    expect(session.clawId).toBe('data-claw');
  });

  it('(vi) 双 path 等价 — store.load() 输出与 parseSessionData(data, filename, audit, this.clawId) 直接输出对照同 shape', async () => {
    // @verifies DialogStore-VERSION-MIGRATION
    const raw = {
      version: 2,
      clawId: 'c1',
      createdAt: '2026-05-29T00:00:00Z',
      updatedAt: '2026-05-29T00:00:00Z',
      systemPrompt: 'sys',
      messages: [
        { role: 'user', content: 'hi' },
        null,
        { role: 'assistant', content: 'hello' },
      ],
      toolsForLLM: [],
    };
    const { session, auditWrites } = await loadViaStore(io, audit, raw, 'c1');
    const directOutcome = parseSessionData(structuredClone(raw), filename, audit, 'c1');
    if (directOutcome.kind !== 'ok') throw new Error('expected ok outcome');
    const direct = directOutcome.session;
    expect(session.version).toEqual(direct.version);
    expect(session.clawId).toEqual(direct.clawId);
    expect(session.systemPrompt).toEqual(direct.systemPrompt);
    expect(session.messages).toEqual(direct.messages);
    expect(session.toolsForLLM).toEqual(direct.toolsForLLM);
    const directAudit = (await readAuditTuples(io)).slice(auditWrites.length);
    expect(directAudit.some(e => eventName(e) === DIALOG_AUDIT_EVENTS.INVARIANT_FAILED)).toBe(true);
  });
});
