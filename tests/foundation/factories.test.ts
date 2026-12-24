import { describe, it, expect, afterEach } from 'vitest';
// eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
import { mkdtempSync, rmSync } from 'fs';
import { readdir, readFile } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

import { createStreamWriter, StreamWriter } from '../../src/foundation/stream/index.js';
import { createSnapshot, Snapshot } from '../../src/foundation/snapshot/index.js';
import { createDialogStore, DialogStore } from '../../src/foundation/dialog-store/index.js';
import { createInboxReader, createOutboxWriter, OutboxWriter, MESSAGING_WRITER_LIMITS_DEFAULT } from '../../src/foundation/messaging/index.js';

import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { createMemoryVersionEngineWorld } from '../utils/memory-version-engine.js';
import { AuditWriter } from '../../src/foundation/audit/writer.js';

let tmpDirs: string[] = [];

function mkEnv() {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  const dir = mkdtempSync(path.join(tmpdir(), 'factories-'));
  tmpDirs.push(dir);
  const fs = createNoFsyncFileSystem(dir);
  const audit = new AuditWriter(fs, 'audit.tsv', null);
  const engineProvider = createMemoryVersionEngineWorld();
  return { dir, fs, audit, engineProvider };
}

describe('L2 factories — 行为契约', () => {
  afterEach(() => {
    for (const d of tmpDirs) {
      rmSync(d, { recursive: true, force: true });
    }
    tmpDirs = [];
  });
  it('所有工厂：不缓存（两次调用返回不同实例）', async () => {
    const { dir, fs, audit, engineProvider } = mkEnv();
    expect(createStreamWriter(fs, audit)).not.toBe(createStreamWriter(fs, audit));
    // phase 1445 Step D: createSnapshot 变 async（工厂内 init）；同一 dir 幂等
    expect(await createSnapshot(dir, fs, audit, [], undefined, engineProvider))
      .not.toBe(await createSnapshot(dir, fs, audit, [], undefined, engineProvider));
    expect(createDialogStore(fs, 'dialog', audit, 'current.json', 'c1')).not.toBe(createDialogStore(fs, 'dialog', audit, 'current.json', 'c1'));
    expect(createInboxReader(fs, audit, '.')).not.toBe(createInboxReader(fs, audit, '.'));
    expect(createOutboxWriter('c1', dir, fs, audit, MESSAGING_WRITER_LIMITS_DEFAULT)).not.toBe(createOutboxWriter('c1', dir, fs, audit, MESSAGING_WRITER_LIMITS_DEFAULT));
  });

  it('createInboxReader：clawRoot 透传，Messaging 派生 inbox 五子目录（结构断言）', async () => {
    const { dir, fs, audit } = mkEnv();
    const r = createInboxReader(fs, audit, 'my_inbox');
    await r.init();
    const sub = (await readdir(path.join(dir, 'my_inbox', 'inbox'))).sort();
    // phase 442: misrouted/ 子目录加入 (review N3-C-H1 / R2-C-N1 隔离方案)
    expect(sub).toEqual(['done', 'failed', 'inflight', 'misrouted', 'pending']);
    // 反向保障：若工厂写错（拼成 'incoming' 或遗漏某子目录），子目录集合偏离
  });

  it('createInboxReader：行为往返（投 pending → drain → markDone 落 done）', async () => {
    // 结构断言只能抓"漏/多一个"，抓不出拼错分隔符（如 `${baseDir}pending` 漏斜杠）。
    // 此用例用真实往返验证工厂拼出的 pending/done 路径可被读写。
    const { dir, fs, audit } = mkEnv();
    const r = createInboxReader(fs, audit, 'tmp-inbox');
    await r.init();
    await fs.writeAtomic('tmp-inbox/inbox/pending/001_hello.md', '---\nid: msg-001\ntype: message\nfrom: test\ntimestamp: 2026-07-12T00:00:00Z\n---\nhello');
    const { entries } = await r.drainInbox();
    expect(entries).toHaveLength(1);
    expect(entries[0].filePath).toContain('tmp-inbox/inbox/pending/001_hello.md');

    await r.markDone(entries[0].filePath);
    const doneFiles = await readdir(path.join(dir, 'tmp-inbox', 'inbox', 'done'));
    expect(doneFiles).toHaveLength(1);
    expect(doneFiles[0]).toContain('001_hello.md');
    // 若工厂体漏斜杠（`${baseDir}pending`），fs.write 会写到 `tmp-inboxpending/` 目录；
    // drainInbox 从拼对的 `tmp-inbox/pending` 读会返回空，断言失败。
  });

  it('createOutboxWriter：clawDir 透传（消息落在 <clawDir>/outbox/pending/）', async () => {
    const { dir, fs, audit } = mkEnv();
    const w = createOutboxWriter('c1', dir, fs, audit, MESSAGING_WRITER_LIMITS_DEFAULT);
    const written = await w.write({ to: 'motion', type: 'question', content: 'hello world' });
    expect(written).toContain(path.join('outbox', 'pending'));
    const contents = await readFile(written, 'utf-8');
    expect(contents.length).toBeGreaterThan(0);
    // clawId 透传：消息 frontmatter 的 From 字段应等于工厂传入的 'c1'
    // 反向保障：若工厂体参数对调（new OutboxWriter(clawDir, clawId, fs, audit)），
    // TS 通过但 From 会变成 dir 绝对路径，此断言失败。
    expect(contents).toContain('from: "c1"');
  });

  it('createDialogStore：clawId 透传且无 UUID 默认兜底（签名要求显式传）', () => {
    const { fs, audit } = mkEnv();
    const sm = createDialogStore(fs, 'dialog', audit, 'current.json', 'explicit-claw-id');
    expect(sm).toBeInstanceOf(DialogStore);
    // 编译期保障：省略 clawId 应 TS 报错——由 tsc 全量检查覆盖，不在此 it 断言
  });

  it('createDialogStore：dialogDir / clawId 透传（同类型 string 对调兜底）', async () => {
    // dialogDir 与 clawId 均为 string 相邻，TS 对调无法捕获——靠行为断言兜底。
    // 可观察锚点（src/foundation/dialog-store/store.ts）：
    //   - L33: currentPath = path.join(dialogDir, 'current.json')
    //   - L148: saved SessionData.clawId = this.clawId
    // 工厂若对调为 new DialogStore(fs, clawId, audit, dialogDir)：
    //   - current.json 会落在 'c1/current.json' 而非 'my_dialog/current.json' → readFile ENOENT
    //   - 或 saved.clawId 会变成 'my_dialog' 而非 'c1' → toBe 断言失败
    const { dir, fs, audit } = mkEnv();
    const sm = createDialogStore(fs, 'my_dialog', audit, 'current.json', 'c1');
    await sm.save({ systemPrompt: 'sp', messages: [{ role: 'user', content: 'hi' }], toolsForLLM: [] });
    const saved = JSON.parse(
      await readFile(path.join(dir, 'my_dialog', 'current.json'), 'utf-8'),
    );
    expect(saved.clawId).toBe('c1');
  });

  it('createStreamWriter / createSnapshot：返回类型正确（结构保底）', async () => {
    const { dir, fs, audit, engineProvider } = mkEnv();
    expect(createStreamWriter(fs, audit)).toBeInstanceOf(StreamWriter);
    // phase 1445 Step D: createSnapshot 变 async（工厂内 init）
    expect(await createSnapshot(dir, fs, audit, [], undefined, engineProvider)).toBeInstanceOf(Snapshot);
  });
});
