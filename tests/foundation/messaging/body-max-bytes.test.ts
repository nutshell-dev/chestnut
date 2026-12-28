/**
 * phase 1820 (message-size-env-bypass): writer wire-size 上限由配置 owner
 * （messaging config-schema）经装配注入，writer 不读 env、不持默认值。
 *
 * 覆盖：注入小上限的 oversize 拒写（write/writeSync/outbox 三路径）+ audit 交付 +
 * 错误文案无 env 提示 / 默认 limits 回归 / schema 默认与覆盖校验。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import { createInboxWriter } from '../../../src/foundation/messaging/inbox-writer.js';
import {
  createOutboxWriter,
  measureInboxMessage,
  messagingConfigSchema,
  writeInboxAsync,
  MESSAGING_BODY_MAX_BYTES_DEFAULT,
  MESSAGING_WRITER_LIMITS_DEFAULT,
} from '../../../src/foundation/messaging/index.js';
import type { InboxMessage } from '../../../src/foundation/messaging/types.js';
import { MESSAGING_AUDIT_EVENTS } from '../../../src/foundation/messaging/audit-events.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, createAuditReader } from '../../../src/foundation/audit/index.js';
import { createTempDir, cleanupTempDir } from '../../utils/temp.js';

const TINY = { bodyMaxBytes: 256 } as const;
const bigBody = 'x'.repeat(4096);

function pendingMdCount(dir: string): number {
  return nodeFs.existsSync(dir) ? nodeFs.readdirSync(dir).filter(n => n.endsWith('.md')).length : 0;
}

describe('phase 1820 messaging writer limits 注入', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    tempDir = await createTempDir('chestnut-test-');
    fs = new NodeFileSystem({ baseDir: tempDir });
    auditFs = new NodeFileSystem({ baseDir: path.join(tempDir, '_audit') });
    audit = createAuditWriter(auditFs, 'audit.tsv');
  });
  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  async function readEvents(): Promise<Array<[string, ...string[]]>> {
    const rows: Array<[string, ...string[]]> = [];
    for await (const rec of createAuditReader(auditFs, 'audit.tsv').read()) rows.push([rec.type, ...rec.cols]);
    return rows;
  }

  function expectOversize(evt: [string, ...string[]] | undefined, eventType: string): void {
    expect(evt).toBeDefined();
    expect(evt![0]).toBe(eventType);
    expect(evt!.join(' ')).toContain('cap=256');
    expect(evt!.some(c => c.startsWith('body_size='))).toBe(true);
    expect(evt!.some(c => c.startsWith('wire_size='))).toBe(true);
  }

  function expectNoPendingFiles(): void {
    expect(pendingMdCount(path.join(tempDir, 'inbox', 'pending'))).toBe(0);
    expect(pendingMdCount(path.join(tempDir, 'outbox', 'pending'))).toBe(0);
  }

  // @verifies Messaging-OVERSIZE
  it('inbox write 超注入上限 → 拒写 + INBOX_BODY_OVERSIZE audit（cap=注入值）', async () => {
    const writer = createInboxWriter(fs, '.', audit, TINY);
    await expect(
      writer.write({ id: 'm1', type: 'text', from: 'a', to: 'b', content: bigBody, timestamp: new Date().toISOString(), priority: 'normal' }),
    ).rejects.toThrow(/exceeds cap 256/);
    const evt = (await readEvents()).find(e => e[0] === MESSAGING_AUDIT_EVENTS.INBOX_BODY_OVERSIZE);
    expectOversize(evt, MESSAGING_AUDIT_EVENTS.INBOX_BODY_OVERSIZE);
    expectNoPendingFiles();
  });

  // @verifies Messaging-OVERSIZE
  it('inbox writeSync 超注入上限 → 拒写（同步路径同一 limits 来源）', async () => {
    const writer = createInboxWriter(fs, '.', audit, TINY);
    expect(() =>
      writer.writeSync({ type: 'text', source: 'a', body: bigBody }),
    ).toThrow(/exceeds cap 256/);
    const evt = (await readEvents()).find(e => e[0] === MESSAGING_AUDIT_EVENTS.INBOX_BODY_OVERSIZE);
    expectOversize(evt, MESSAGING_AUDIT_EVENTS.INBOX_BODY_OVERSIZE);
    expectNoPendingFiles();
  });

  // @verifies Messaging-OVERSIZE
  it('outbox write 超注入上限 → 拒写 + 文案无 env 提示（env 覆盖已废止）', async () => {
    const writer = createOutboxWriter('claw-a' as Parameters<typeof createOutboxWriter>[0], tempDir, fs, audit, TINY);
    await expect(
      writer.write({ type: 'report', to: 'motion', content: bigBody }),
    ).rejects.toThrow(/exceeds cap 256/);
    const events = await readEvents();
    expectOversize(events.find(e => e[0] === MESSAGING_AUDIT_EVENTS.OUTBOX_BODY_OVERSIZE), MESSAGING_AUDIT_EVENTS.OUTBOX_BODY_OVERSIZE);
    const err = await writer.write({ type: 'report', to: 'motion', content: bigBody }).catch(e => e);
    expect(String(err?.message)).not.toContain('env CHESTNUT');
    expectNoPendingFiles();
  });

  it('默认 limits（64 KiB）下典型消息正常写入（数值回归）', async () => {
    const writer = createInboxWriter(fs, '.', audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    await expect(
      writer.write({ id: 'm2', type: 'text', from: 'a', to: 'b', content: 'hello', timestamp: new Date().toISOString(), priority: 'normal' }),
    ).resolves.toBeUndefined();
    expect(MESSAGING_WRITER_LIMITS_DEFAULT.bodyMaxBytes).toBe(64 * 1024);
  });

  // @verifies Messaging-DEFAULT
  it('默认 64 KiB 下 measureInboxMessage 与 writeInboxAsync 临界接受边界完全一致', async () => {
    const base: InboxMessage = {
      id: 'default-boundary', type: 'text', from: 'a', to: 'b', content: '',
      timestamp: new Date().toISOString(), priority: 'normal',
    };
    const maxBytes = MESSAGING_WRITER_LIMITS_DEFAULT.bodyMaxBytes;
    const overhead = measureInboxMessage(base).wireBytes;
    const exact: InboxMessage = { ...base, content: 'a'.repeat(maxBytes - overhead) };
    const over: InboxMessage = { ...base, content: 'a'.repeat(maxBytes - overhead + 1) };

    expect(measureInboxMessage(exact)).toEqual({ wireBytes: maxBytes, maxBytes, fits: true });
    expect(measureInboxMessage(over)).toEqual({ wireBytes: maxBytes + 1, maxBytes, fits: false });

    await writeInboxAsync(fs, tempDir, exact, audit);
    const pendingDir = path.join(tempDir, 'inbox', 'pending');
    expect(pendingMdCount(pendingDir)).toBe(1);

    await expect(writeInboxAsync(fs, tempDir, over, audit)).rejects.toThrow(/exceeds cap/);
    expect(pendingMdCount(pendingDir)).toBe(1);
  });

  // @verifies Messaging-DEFAULT
  it('显式 bodyMaxBytes=256 下 measureInboxMessage 与 createInboxWriter 临界接受边界一致', async () => {
    const base: InboxMessage = {
      id: 'explicit-boundary', type: 'text', from: 'a', to: 'b', content: '',
      timestamp: new Date().toISOString(), priority: 'normal',
    };
    const overhead = measureInboxMessage(base, TINY).wireBytes;
    const exact: InboxMessage = { ...base, content: 'a'.repeat(TINY.bodyMaxBytes - overhead) };
    const over: InboxMessage = { ...base, content: 'a'.repeat(TINY.bodyMaxBytes - overhead + 1) };

    expect(measureInboxMessage(exact, TINY)).toEqual({ wireBytes: 256, maxBytes: 256, fits: true });
    expect(measureInboxMessage(over, TINY)).toEqual({ wireBytes: 257, maxBytes: 256, fits: false });

    const writer = createInboxWriter(fs, '.', audit, TINY);
    await writer.write(exact);
    const pendingDir = path.join(tempDir, 'inbox', 'pending');
    expect(pendingMdCount(pendingDir)).toBe(1);

    await expect(writer.write(over)).rejects.toThrow(/exceeds cap 256/);
    expect(pendingMdCount(pendingDir)).toBe(1);
  });
});

describe('phase 1820 messagingConfigSchema（配置 owner）', () => {
  // @verifies Messaging-LIMIT
  it('缺省填充默认 64 KiB（yaml 无 messaging 段 → owner 默认）', () => {
    expect(messagingConfigSchema.parse({}).body_max_bytes).toBe(MESSAGING_BODY_MAX_BYTES_DEFAULT);
  });

  // @verifies Messaging-LIMIT
  it('yaml 覆盖生效', () => {
    expect(messagingConfigSchema.parse({ body_max_bytes: 128 }).body_max_bytes).toBe(128);
  });

  // @verifies Messaging-LIMIT
  it.each([0, -1, 1.5, '65536'])('非法值 %s → 校验拒绝', (v) => {
    expect(() => messagingConfigSchema.parse({ body_max_bytes: v })).toThrow();
  });
});
