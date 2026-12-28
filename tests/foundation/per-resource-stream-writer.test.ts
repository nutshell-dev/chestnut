import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as nativePath from 'path';
import * as nativeFs from 'fs';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import {
  createPerResourceStreamWriter,
  STREAM_FILE,
} from '../../src/foundation/stream/index.js';
import { PerResourceStreamWriter } from '../../src/foundation/stream/per-resource-writer.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { createAuditWriter } from '../../src/foundation/audit/index.js';
import { createAuditReader } from '../../src/foundation/audit/reader.js';
import { STREAM_AUDIT_EVENTS } from '../../src/foundation/stream/audit-events.js';

type AuditTuple = [string, ...string[]];

describe('PerResourceStreamWriter', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;
  let streamPath: string;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('per-resource-stream-data-');
    auditDir = await createTrackedTempDir('per-resource-stream-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
    streamPath = nativePath.join(dataDir, 'sub', STREAM_FILE);
    fs.ensureDirSync('sub');
  });

  afterEach(async () => {
    try {
      expect(audit.disposeWithOutcome().observations.every(o => o.kind === 'completed')).toBe(true);
    } finally {
      await cleanupTempDir(dataDir);
      await cleanupTempDir(auditDir);
    }
  });

  async function readAudit(): Promise<AuditTuple[]> {
    const reader = createAuditReader(auditFs, 'audit.tsv');
    try {
      const out: AuditTuple[] = [];
      for await (const rec of reader.read()) out.push([rec.type, ...rec.cols]);
      return out;
    } finally {
      reader.close();
    }
  }

  // @verifies Stream-RESOURCE-APPEND
  it('appends JSONL line per event without extra identity fields and returns void', () => {
    const w = createPerResourceStreamWriter(fs, `sub/${STREAM_FILE}`, audit);
    expect(w).toBeInstanceOf(PerResourceStreamWriter);
    expect(w.write({ ts: 100, type: 'task_attempt_start', taskId: 'T1' })).toBeUndefined();
    expect(w.write({ ts: 200, type: 'thinking_delta', delta: 'hi' })).toBeUndefined();
    const content = nativeFs.readFileSync(streamPath, 'utf-8');
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({ ts: 100, type: 'task_attempt_start', taskId: 'T1' });
    expect(JSON.parse(lines[1])).toEqual({ ts: 200, type: 'thinking_delta', delta: 'hi' });
  });

  // @verifies Stream-RESOURCE-APPEND
  it('does not require open()/close() lifecycle', () => {
    const w = createPerResourceStreamWriter(fs, `sub/${STREAM_FILE}`, audit);
    expect('open' in w).toBe(false);
    expect('close' in w).toBe(false);
    expect(w.write({ ts: 100, type: 'turn_start' })).toBeUndefined();
    expect(nativeFs.readFileSync(streamPath, 'utf-8').trim().split('\n')).toHaveLength(1);
  });

  // @verifies Stream-RESOURCE-ERROR
  // @verifies Stream-APPEND-FAILURE
  it('emits APPEND_FAILED with target path, non-empty reason and body on out-of-base write failure', async () => {
    const w = createPerResourceStreamWriter(fs, '/outside/base/stream.jsonl', audit);
    const res = w.write({ ts: 100, type: 'task_started', taskId: 'T2' });
    expect(res).toBeUndefined();

    const failed = (await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.APPEND_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toEqual(expect.arrayContaining(['path=/outside/base/stream.jsonl', 'type=task_started']));
    expect(failed[0].some(c => c.startsWith('reason=') && c.length > 'reason='.length)).toBe(true);
    const bodyCol = failed[0].find(c => c.startsWith('body='));
    expect(bodyCol).toBeDefined();
    expect(bodyCol).toContain('"taskId":"T2"');
  });

  // @verifies Stream-APPEND-FAILURE
  // @verifies Stream-RESOURCE-ERROR
  it('emits APPEND_FAILED on real EISDIR directory collision for relative path', async () => {
    fs.ensureDirSync(`sub/${STREAM_FILE}`);
    const w = createPerResourceStreamWriter(fs, `sub/${STREAM_FILE}`, audit);
    const res = w.write({ ts: 101, type: 'task_started', taskId: 'T3' });
    expect(res).toBeUndefined();

    const failed = (await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.APPEND_FAILED);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toEqual(expect.arrayContaining([`path=sub/${STREAM_FILE}`, 'type=task_started']));
    expect(failed[0].some(c => c.startsWith('reason=') && c.length > 'reason='.length)).toBe(true);
    expect(failed[0].find(c => c.startsWith('body='))).toContain('"taskId":"T3"');
  });
});
