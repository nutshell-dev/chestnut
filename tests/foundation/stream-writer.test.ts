import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as nativeFs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { StreamWriter, STREAM_FILE } from '../../src/foundation/stream/index.js';
import { STREAM_AUDIT_EVENTS } from '../../src/foundation/stream/audit-events.js';
import { createAuditWriter } from '../../src/foundation/audit/index.js';
import { createAuditReader } from '../../src/foundation/audit/reader.js';

type AuditTuple = [string, ...string[]];
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const ARCHIVE_DIR = 'logs/stream';
const archiveName = (ts: number, suffix: string) => `stream.${ts}_${suffix}.jsonl`;

function wrapFs(base: FileSystem, overrides: Partial<FileSystem>): FileSystem {
  return Object.assign(Object.create(base), overrides);
}

describe('stream-writer (real NodeFileSystem + real AuditWriter)', () => {
  let dataDir: string;
  let auditDir: string;
  let fs: NodeFileSystem;
  let auditFs: NodeFileSystem;
  let audit: ReturnType<typeof createAuditWriter>;

  beforeEach(async () => {
    dataDir = await createTrackedTempDir('stream-writer-data-');
    auditDir = await createTrackedTempDir('stream-writer-audit-');
    fs = new NodeFileSystem({ baseDir: dataDir });
    auditFs = new NodeFileSystem({ baseDir: auditDir });
    audit = createAuditWriter(auditFs, 'audit.tsv', null);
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

  function seedArchives(names: string[]): void {
    fs.ensureDirSync(ARCHIVE_DIR);
    for (const name of names) fs.writeAtomicSync(`${ARCHIVE_DIR}/${name}`, `payload:${name}\n`);
  }

  it('SESSION-APPEND: appends newline-delimited JSON preserving old lines and unknown fields', async () => {
    // @verifies Stream-SESSION-APPEND
    const writer = new StreamWriter(fs, audit);
    writer.open();
    const e1 = { ts: 1, type: 'test', customTag: 'keep', nested: { k: '中文' } };
    const e2 = { ts: 2, type: 'second', extra: [1, 2] };
    const e3 = { ts: 3, type: 'third', customTag: 'more' };

    expect(writer.write(e1)).toBeUndefined();
    const afterFirst = fs.readSync(STREAM_FILE);
    expect(afterFirst).toBe(`${JSON.stringify(e1)}\n`);
    expect(writer.write(e2)).toBeUndefined();
    expect(writer.write(e3)).toBeUndefined();

    const content = fs.readSync(STREAM_FILE);
    expect(content.startsWith(afterFirst)).toBe(true);
    expect(content).toBe([e1, e2, e3].map(e => JSON.stringify(e)).join('\n') + '\n');
    expect(content.trim().split('\n').map(l => JSON.parse(l))).toEqual([e1, e2, e3]);
    expect((await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.APPEND_FAILED)).toEqual([]);
  });

  it('APPEND-FAILURE: real EISDIR append failure records reason/body, returns undefined, then recovers', async () => {
    // @verifies Stream-APPEND-FAILURE
    const writer = new StreamWriter(fs, audit);
    writer.open();
    fs.deleteSync(STREAM_FILE);
    fs.ensureDirSync(STREAM_FILE);

    const res = writer.write({ ts: 1, type: 'fail_evt', note: 'payload-x' });
    expect(res).toBeUndefined();

    const failed = (await readAudit()).find(e => e[0] === STREAM_AUDIT_EVENTS.APPEND_FAILED);
    expect(failed).toBeDefined();
    expect(failed).toEqual(expect.arrayContaining(['path=stream.jsonl', 'type=fail_evt']));
    expect(failed?.some(c => c.startsWith('reason=') && c.length > 'reason='.length)).toBe(true);
    const bodyCol = failed?.find(c => c.startsWith('body='));
    expect(bodyCol).toContain('"type":"fail_evt"');
    expect(bodyCol).toContain('"note":"payload-x"');

    fs.removeDirSync(STREAM_FILE);
    expect(writer.write({ ts: 2, type: 'ok_evt' })).toBeUndefined();
    expect(fs.readSync(STREAM_FILE)).toBe(`${JSON.stringify({ ts: 2, type: 'ok_evt' })}\n`);
  });

  it('WRITER-LIFECYCLE: write before open drops with WRITE_BEFORE_OPEN and no file', async () => {
    // @verifies Stream-WRITER-LIFECYCLE
    const writer = new StreamWriter(fs, audit);
    expect(writer.write({ ts: 1, type: 'dropped' })).toBeUndefined();
    expect(fs.existsSync(STREAM_FILE)).toBe(false);

    const events = await readAudit();
    expect(events.filter(e => e[0] === STREAM_AUDIT_EVENTS.WRITE_BEFORE_OPEN)).toEqual([
      [STREAM_AUDIT_EVENTS.WRITE_BEFORE_OPEN, 'path=stream.jsonl', 'type=dropped', 'ts=1', 'state=created', 'reason=writer_not_open'],
    ]);
    expect(events.filter(e => e[0] === STREAM_AUDIT_EVENTS.WRITE_AFTER_CLOSE)).toEqual([]);
  });

  it('WRITER-LIFECYCLE: open/close idempotent, post-close write preserves bytes and emits WRITE_AFTER_CLOSE', async () => {
    // @verifies Stream-WRITER-LIFECYCLE
    fs.writeAtomicSync(STREAM_FILE, '{"ts":0,"type":"old"}\n');
    const writer = new StreamWriter(fs, audit);
    writer.open();
    writer.open();
    expect(fs.listSync(ARCHIVE_DIR)).toHaveLength(1);
    writer.write({ ts: 1, type: 'live' });
    const bytesBeforeClose = Buffer.byteLength(fs.readSync(STREAM_FILE), 'utf8');

    expect(() => { writer.close(); writer.close(); }).not.toThrow();
    expect(writer.write({ ts: 2, type: 'late' })).toBeUndefined();
    expect(Buffer.byteLength(fs.readSync(STREAM_FILE), 'utf8')).toBe(bytesBeforeClose);

    const events = await readAudit();
    expect(events.filter(e => e[0] === STREAM_AUDIT_EVENTS.WRITER_OPEN_CREATED_EMPTY)).toHaveLength(1);
    const afterClose = events.filter(e => e[0] === STREAM_AUDIT_EVENTS.WRITE_AFTER_CLOSE);
    expect(afterClose).toHaveLength(1);
    expect(afterClose[0]).toEqual(expect.arrayContaining([
      'path=stream.jsonl', 'type=late', 'state=closed', 'reason=writer_closed',
    ]));
  });

  it('WRITER-LIFECYCLE: non-EEXIST exclusive create failure throws original error and stays created', async () => {
    // @verifies Stream-WRITER-LIFECYCLE
    let injectCount = 0;
    const injectedErr = Object.assign(new Error('open blocked'), { code: 'EACCES' });
    const wrappedFs = wrapFs(fs, {
      writeExclusiveSync: () => { injectCount++; throw injectedErr; },
    });
    const writer = new StreamWriter(wrappedFs, audit);

    let caught: unknown;
    try { writer.open(); } catch (err) { caught = err; }
    expect(caught).toBe(injectedErr);
    expect(injectCount).toBe(1);

    expect(writer.write({ ts: 2, type: 'after_failed_open' })).toBeUndefined();
    expect(fs.existsSync(STREAM_FILE)).toBe(false);
    const beforeOpen = (await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.WRITE_BEFORE_OPEN);
    expect(beforeOpen).toHaveLength(1);
    expect(beforeOpen[0]).toEqual(expect.arrayContaining(['type=after_failed_open', 'ts=2', 'state=created']));
  });

  it('OPEN-ARCHIVE-RACE: reopen repairs tail before archive and creates empty active file', async () => {
    // @verifies Stream-OPEN-ARCHIVE-RACE
    const line1 = '{"ts":1,"type":"a"}\n';
    const line2 = '{"ts":2,"type":"b"}\n';
    nativeFs.writeFileSync(path.join(dataDir, STREAM_FILE), line1 + line2 + '{"ts":3,"type":"par', 'utf-8');

    const writer = new StreamWriter(fs, audit);
    writer.open();

    const archives = fs.listSync(ARCHIVE_DIR);
    expect(archives).toHaveLength(1);
    expect(fs.readSync(archives[0].path)).toBe(line1 + line2);
    expect(fs.existsSync(STREAM_FILE)).toBe(true);
    expect(fs.readSync(STREAM_FILE)).toBe('');

    const events = await readAudit();
    expect(events.some(e => e[0] === STREAM_AUDIT_EVENTS.TRUNCATION_REPAIRED)).toBe(true);
    expect(events.some(e => e[0] === STREAM_AUDIT_EVENTS.WRITER_OPEN_CREATED_EMPTY)).toBe(true);
  });

  it('OPEN-ARCHIVE-RACE: real kernel O_EXCL EEXIST race preserves ASCII CLI content and appends after it', async () => {
    // @verifies Stream-OPEN-ARCHIVE-RACE
    const oldLine = '{"ts":1,"type":"old"}\n';
    nativeFs.writeFileSync(path.join(dataDir, STREAM_FILE), oldLine, 'utf-8');
    const cliLine = JSON.stringify({ ts: 100, type: 'system_notify', contractId: 'c-001' }) + '\n';
    let raceInjectCount = 0;
    const wrappedFs = wrapFs(fs, {
      moveSync: (from: string, to: string) => {
        fs.moveSync(from, to);
        if (from === STREAM_FILE && raceInjectCount === 0) {
          raceInjectCount++;
          nativeFs.writeFileSync(path.join(dataDir, STREAM_FILE), cliLine, 'utf-8');
        }
      },
    });

    const writer = new StreamWriter(wrappedFs, audit);
    writer.open();
    expect(raceInjectCount).toBe(1);

    const archives = fs.listSync(ARCHIVE_DIR);
    expect(archives).toHaveLength(1);
    expect(fs.readSync(archives[0].path)).toBe(oldLine);
    expect(fs.readSync(STREAM_FILE)).toBe(cliLine);

    const events = await readAudit();
    const raced = events.find(e => e[0] === STREAM_AUDIT_EVENTS.WRITER_OPEN_PRESERVED_RACED);
    expect(raced).toEqual(expect.arrayContaining(['path=stream.jsonl', 'reason=cli_cross_process_append_race_won']));

    writer.write({ ts: 200, type: 'daemon_evt' });
    const lines = fs.readSync(STREAM_FILE).split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ ts: 100, type: 'system_notify', contractId: 'c-001' });
    expect(JSON.parse(lines[1])).toEqual({ ts: 200, type: 'daemon_evt' });
  });

  it('RETENTION-PRUNE: unconfigured retention keeps all archives and unrelated files', async () => {
    // @verifies Stream-RETENTION-PRUNE
    const now = Date.now();
    const names = [
      archiveName(now - 60 * DAY_MS, 'aaaa1111'),
      archiveName(now - 2 * DAY_MS, 'bbbb2222'),
      archiveName(now - HOUR_MS, 'cccc3333'),
    ];
    seedArchives(names);
    fs.writeAtomicSync(`${ARCHIVE_DIR}/notes.txt`, 'notes');
    fs.writeAtomicSync(`${ARCHIVE_DIR}/other.jsonl`, 'other');

    const writer = new StreamWriter(fs, audit);
    writer.open();

    for (const name of names) expect(fs.readSync(`${ARCHIVE_DIR}/${name}`)).toBe(`payload:${name}\n`);
    expect(fs.readSync(`${ARCHIVE_DIR}/notes.txt`)).toBe('notes');
    expect(fs.readSync(`${ARCHIVE_DIR}/other.jsonl`)).toBe('other');
    expect(fs.existsSync(STREAM_FILE)).toBe(true);
  });

  it('RETENTION-PRUNE: maxFiles only keeps newest N archives and leaves unrelated files', async () => {
    // @verifies Stream-RETENTION-PRUNE
    const base = Date.now() - 10 * DAY_MS;
    const names = [1, 2, 3, 4].map(i => archiveName(base + i * HOUR_MS, `f${i}111111`));
    seedArchives(names);
    fs.writeAtomicSync(`${ARCHIVE_DIR}/notes.txt`, 'notes');

    const writer = new StreamWriter(fs, audit, { maxFiles: 2 });
    writer.open();

    const remaining = fs.listSync(ARCHIVE_DIR, { pattern: '^stream\\.\\d+_[A-Za-z0-9]+\\.jsonl$' }).map(e => e.name).sort();
    expect(remaining).toEqual(names.slice(2).sort());
    expect(fs.readSync(`${ARCHIVE_DIR}/notes.txt`)).toBe('notes');
    expect(fs.existsSync(STREAM_FILE)).toBe(true);
  });

  it('RETENTION-PRUNE: maxDays only removes expired archives and leaves recent and unrelated files', async () => {
    // @verifies Stream-RETENTION-PRUNE
    const now = Date.now();
    const expired = [archiveName(now - 20 * DAY_MS, 'd20aaaa'), archiveName(now - 10 * DAY_MS, 'd10bbbb')];
    const recent = [archiveName(now - 2 * DAY_MS, 'd2ccccc'), archiveName(now - HOUR_MS, 'h1ddddd')];
    seedArchives([...expired, ...recent]);
    fs.writeAtomicSync(`${ARCHIVE_DIR}/keep.log`, 'keep');

    const writer = new StreamWriter(fs, audit, { maxDays: 7 });
    writer.open();

    for (const name of expired) expect(fs.existsSync(`${ARCHIVE_DIR}/${name}`)).toBe(false);
    for (const name of recent) expect(fs.readSync(`${ARCHIVE_DIR}/${name}`)).toBe(`payload:${name}\n`);
    expect(fs.readSync(`${ARCHIVE_DIR}/keep.log`)).toBe('keep');
    expect(fs.existsSync(STREAM_FILE)).toBe(true);
  });

  it('RETENTION-PRUNE: maxFiles and maxDays apply union pruning without touching active file', async () => {
    // @verifies Stream-RETENTION-PRUNE
    const now = Date.now();
    const expired = [archiveName(now - 20 * DAY_MS, 'e20aaaa'), archiveName(now - 10 * DAY_MS, 'e10bbbb')];
    const recent = [archiveName(now - 3 * DAY_MS, 'r3aaaaa'), archiveName(now - 2 * DAY_MS, 'r2bbbbb'), archiveName(now - DAY_MS, 'r1ccccc')];
    seedArchives([...expired, ...recent]);
    const activeContent = '{"ts":9,"type":"previous_session"}\n';
    nativeFs.writeFileSync(path.join(dataDir, STREAM_FILE), activeContent, 'utf-8');
    fs.writeAtomicSync('unrelated.log', 'unrelated');

    const writer = new StreamWriter(fs, audit, { maxFiles: 3, maxDays: 7 });
    writer.open();

    for (const name of [...expired, recent[0]]) expect(fs.existsSync(`${ARCHIVE_DIR}/${name}`)).toBe(false);
    for (const name of recent.slice(1)) expect(fs.existsSync(`${ARCHIVE_DIR}/${name}`)).toBe(true);
    const remaining = fs.listSync(ARCHIVE_DIR, { pattern: '^stream\\.\\d+_[A-Za-z0-9]+\\.jsonl$' });
    expect(remaining).toHaveLength(3);
    expect(remaining.some(e => fs.readSync(e.path) === activeContent)).toBe(true);
    expect(fs.readSync('unrelated.log')).toBe('unrelated');
    expect(fs.existsSync(STREAM_FILE)).toBe(true);
    expect(fs.readSync(STREAM_FILE)).toBe('');
  });

  it('regression: open archive failure emits ARCHIVE_FAILED and writes session_boundary (no @verifies)', async () => {
    nativeFs.writeFileSync(path.join(dataDir, STREAM_FILE), '{"ts":0}\n', 'utf-8');
    let moveCount = 0;
    const wrappedFs = wrapFs(fs, {
      moveSync: (from: string, to: string) => {
        if (from === STREAM_FILE) { moveCount++; throw new Error('move blocked'); }
        return fs.moveSync(from, to);
      },
    });
    const writer = new StreamWriter(wrappedFs, audit);
    writer.open();
    expect(moveCount).toBe(1);

    expect((await readAudit()).some(e => e[0] === STREAM_AUDIT_EVENTS.ARCHIVE_FAILED)).toBe(true);
    const lines = fs.readSync(STREAM_FILE).trim().split('\n').map(l => JSON.parse(l));
    expect(lines[0]).toEqual({ ts: 0 });
    expect(lines[lines.length - 1]).toMatchObject({ type: 'session_boundary', reason: 'archive_failed' });
  });

  it('regression: pruneArchives single-file delete failure emits ARCHIVE_PRUNE_FAILED with path (no @verifies)', async () => {
    seedArchives(['stream.1000_abcdef.jsonl', 'stream.2000_fedcba.jsonl']);
    let delCount = 0;
    const wrappedFs = wrapFs(fs, {
      deleteSync: (p: string) => {
        if (p.includes('stream.1000')) { delCount++; throw new Error('delete blocked'); }
        return fs.deleteSync(p);
      },
    });
    new StreamWriter(wrappedFs, audit, { maxFiles: 1 }).open();
    expect(delCount).toBe(1);

    const pruneEvents = (await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.ARCHIVE_PRUNE_FAILED);
    expect(pruneEvents.length).toBeGreaterThanOrEqual(1);
    expect(pruneEvents[0].some(c => c.startsWith('path=') && c.includes('stream.1000'))).toBe(true);
  });

  it('regression: pruneArchives outer failure emits ARCHIVE_PRUNE_FAILED without path (no @verifies)', async () => {
    seedArchives(['stream.1000_abcdef.jsonl']);
    let listCount = 0;
    const wrappedFs = wrapFs(fs, {
      listSync: (rel: string) => {
        if (rel === ARCHIVE_DIR) { listCount++; throw new Error('list blocked'); }
        return fs.listSync(rel);
      },
    });
    new StreamWriter(wrappedFs, audit, { maxFiles: 1 }).open();
    expect(listCount).toBe(1);

    const pruneEvents = (await readAudit()).filter(e => e[0] === STREAM_AUDIT_EVENTS.ARCHIVE_PRUNE_FAILED);
    expect(pruneEvents.length).toBeGreaterThanOrEqual(1);
    expect(pruneEvents.some(e => !e.some(c => c.startsWith('path=')))).toBe(true);
  });
});
