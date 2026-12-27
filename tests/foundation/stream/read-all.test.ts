import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as nativeFs from 'fs';
import * as nativePath from 'path';
import { readAll, STREAM_FILE } from '../../../src/foundation/stream/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter } from '../../../src/foundation/audit/index.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

describe('readAll', () => {
  let tempDir: string;
  let fs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    tempDir = await createTrackedTempDir('stream-read-all-');
    fs = new NodeFileSystem({ baseDir: tempDir });
    audit = createAuditWriter(fs, 'audit.tsv');
  });

  afterEach(async () => {
    await cleanupTempDir(tempDir);
  });

  // @verifies Stream-READ-ALL
  it('文件缺席返回空列表且零审计', async () => {
    await expect(readAll(fs, STREAM_FILE, audit)).resolves.toEqual([]);
    const auditContent = fs.existsSync('audit.tsv') ? fs.readSync('audit.tsv') : '';
    expect(auditContent).toBe('');
  });

  // @verifies Stream-READ-ALL
  it('按序读取全部有效事件并保留扩展字段与原文件字节', async () => {
    const first = {
      ts: 1,
      type: 'turn_start',
      message: '你好，Stream',
      extension: { nested: true },
    };
    const second = {
      ts: 2,
      type: 'text_delta',
      delta: '读取完成',
      unknownField: ['保留', 42],
    };
    fs.appendSync(STREAM_FILE, `${JSON.stringify(first)}\n\n${JSON.stringify(second)}\n`);
    const streamPath = nativePath.join(tempDir, STREAM_FILE);
    const before = nativeFs.readFileSync(streamPath);

    await expect(readAll(fs, STREAM_FILE, audit)).resolves.toEqual([first, second]);
    expect(nativeFs.readFileSync(streamPath)).toEqual(before);
  });

  // @verifies Stream-READ-ALL
  it('跳过损坏 JSON 行并留证，交付前后有效事件且不改原文件', async () => {
    const first = { ts: 1, type: 'turn_start' };
    const second = { ts: 2, type: 'turn_end', result: '成功' };
    fs.appendSync(STREAM_FILE, `${JSON.stringify(first)}\n{bad json\n${JSON.stringify(second)}\n`);
    const streamPath = nativePath.join(tempDir, STREAM_FILE);
    const before = nativeFs.readFileSync(streamPath);

    await expect(readAll(fs, STREAM_FILE, audit)).resolves.toEqual([first, second]);
    expect(nativeFs.readFileSync(streamPath)).toEqual(before);
    const auditContent = fs.readSync('audit.tsv');
    expect(auditContent).toContain('stream_reader_parse_failed');
    expect(auditContent).toContain('line_prefix=');
    expect(auditContent).toContain('reason=');
  });

  // @verifies Stream-READ-ALL
  it('真实读取失败抛出错误并记录 stream_reader_read_failed', async () => {
    fs.ensureDirSync('dir-as-stream.jsonl');

    await expect(readAll(fs, 'dir-as-stream.jsonl', audit)).rejects.toThrow();
    const auditContent = fs.readSync('audit.tsv');
    expect(auditContent).toContain('stream_reader_read_failed');
    expect(auditContent).toContain('reason=');
  });
});
