import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
// eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
import { mkdtempSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import {
  createSystemAudit,
  type AuditLog,
  type FallbackDumpResult,
} from '../../../src/foundation/audit/index.js';
import { DispatchingAuditWriter } from '../../../src/foundation/audit/dispatching-writer.js';
import { AuditWriter } from '../../../src/foundation/audit/writer.js';
import { _resetFallbackForTest } from '../../../src/foundation/audit/writer.js';
import { createAuditReader, type AuditRecord } from '../../../src/foundation/audit/reader.js';

describe('DispatchingAuditWriter (phase 159)', () => {
  let tmpDir: string;

  beforeEach(() => {
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = mkdtempSync(join(tmpdir(), 'phase159-dw-'));
    _resetFallbackForTest();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const makeTypeToFile = () =>
    new Map([
      ['daemon_liveness_heartbeat', 'tick'],
      ['daemon_loop_iteration', 'tick'],
      ['viewport_render_batch', 'viewport'],
    ]);

  it('constructs distinct AuditWriter instances per file', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const dw = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());

    expect(dw._getWriterForFile('audit')).toBeInstanceOf(AuditWriter);
    expect(dw._getWriterForFile('tick')).toBeInstanceOf(AuditWriter);
    expect(dw._getWriterForFile('viewport')).toBeInstanceOf(AuditWriter);
  });

  // @verifies AuditLog-FILE-ROUTING
  it('emits registered type to correct file', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const dw = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());

    dw.write('daemon_liveness_heartbeat', 'job=dream-trigger');

    expect(existsSync(join(tmpDir, 'tick.tsv'))).toBe(true);
    const tickContent = readFileSync(join(tmpDir, 'tick.tsv'), 'utf-8');
    expect(tickContent).toContain('daemon_liveness_heartbeat');
    expect(tickContent).toContain('job=dream-trigger');
  });

  // @verifies AuditLog-FILE-ROUTING
  it('emits unregistered type to default audit file', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const dw = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());

    dw.write('turn_start', 'trace_id=t1');

    expect(existsSync(join(tmpDir, 'audit.tsv'))).toBe(true);
    const auditContent = readFileSync(join(tmpDir, 'audit.tsv'), 'utf-8');
    expect(auditContent).toContain('turn_start');
    expect(auditContent).toContain('trace_id=t1');
  });

  // @verifies AuditLog-FILE-ROUTING
  it('per-file seq counters are independent', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const dw = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());

    dw.write('daemon_liveness_heartbeat', 'job=a');
    dw.write('turn_start', 'trace_id=t1');
    dw.write('daemon_liveness_heartbeat', 'job=b');
    dw.write('turn_end', 'trace_id=t1');

    const tickContent = readFileSync(join(tmpDir, 'tick.tsv'), 'utf-8');
    const auditContent = readFileSync(join(tmpDir, 'audit.tsv'), 'utf-8');

    expect(tickContent).toContain('seq=1');
    expect(tickContent).toContain('seq=2');
    expect(auditContent).toContain('seq=1');
    expect(auditContent).toContain('seq=2');
  });

  it('dispose cascades to all internal writers', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const dw = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());
    dw.write('daemon_liveness_heartbeat', 'job=x');
    expect(() => dw.dispose()).not.toThrow();
  });

  it('I3: single writer disposeWithOutcome preserves the original fallback result', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const writer = new AuditWriter(fs, join(tmpDir, 'audit.tsv'));
    const fallback: FallbackDumpResult = {
      kind: 'pending_retry',
      path: join(tmpDir, 'fallback.tsv'),
      error: new Error('fallback fsync failed'),
      entries: 2,
    };
    const dispose = vi.spyOn(writer, 'dispose').mockReturnValue(fallback);

    expect(writer.disposeWithOutcome()).toEqual({
      observations: [{ kind: 'completed', result: fallback }],
    });
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('I3: routing disposeWithOutcome retains null, throws and failures while visiting every writer', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const dw = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());
    const audit = dw._getWriterForFile('audit');
    const tick = dw._getWriterForFile('tick');
    const viewport = dw._getWriterForFile('viewport');
    if (!audit || !tick || !viewport) throw new Error('expected all routed writers');
    const disposeError = new Error('tick dispose failed');
    const fallback: FallbackDumpResult = {
      kind: 'failed_retained',
      error: new Error('viewport fallback failed'),
      entries: 3,
    };
    const auditDispose = vi.spyOn(audit, 'dispose').mockReturnValue(null);
    const tickDispose = vi.spyOn(tick, 'dispose').mockImplementation(() => { throw disposeError; });
    const viewportDispose = vi.spyOn(viewport, 'dispose').mockReturnValue(fallback);

    const outcome = dw.disposeWithOutcome();

    expect(outcome).toEqual({
      observations: [
        { kind: 'completed', result: null },
        { kind: 'threw', error: disposeError },
        { kind: 'completed', result: fallback },
      ],
    });
    expect(auditDispose).toHaveBeenCalledTimes(1);
    expect(tickDispose).toHaveBeenCalledTimes(1);
    expect(viewportDispose).toHaveBeenCalledTimes(1);
  });

  it('createSystemAudit without options returns single AuditWriter (backward compat)', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const audit = createSystemAudit(fs, tmpDir);

    audit.write('turn_start', 'trace_id=t1');
    audit.write('daemon_liveness_heartbeat', 'job=x');

    expect(existsSync(join(tmpDir, 'audit.tsv'))).toBe(true);
    expect(existsSync(join(tmpDir, 'tick.tsv'))).toBe(false);

    const auditContent = readFileSync(join(tmpDir, 'audit.tsv'), 'utf-8');
    expect(auditContent).toContain('turn_start');
    expect(auditContent).toContain('daemon_liveness_heartbeat');
  });

  it('createSystemAudit with empty typeToFile Map returns single AuditWriter', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const audit = createSystemAudit(fs, tmpDir, { typeToFile: new Map() });

    audit.write('daemon_liveness_heartbeat', 'job=x');

    expect(existsSync(join(tmpDir, 'audit.tsv'))).toBe(true);
    expect(existsSync(join(tmpDir, 'tick.tsv'))).toBe(false);
  });

  it('createSystemAudit with typeToFile returns DispatchingAuditWriter', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const audit = createSystemAudit(fs, tmpDir, {
      typeToFile: makeTypeToFile(),
    });

    audit.write('daemon_liveness_heartbeat', 'job=x');

    expect(existsSync(join(tmpDir, 'tick.tsv'))).toBe(true);
  });

  it('AuditLog brand compiles', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const dw: AuditLog = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());
    expect(dw.__brand).toBe('AuditLog');
  });

  // @verifies AuditLog-REOPEN-CONTINUITY
  it('reopening same physical files preserves old rows and restarts per-instance seq', async () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    const auditPath = join(tmpDir, 'audit.tsv');
    const tickPath = join(tmpDir, 'tick.tsv');

    const dw1 = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());
    dw1.write('turn_start', 'phase=first');
    dw1.write('turn_end', 'phase=first');
    dw1.write('daemon_liveness_heartbeat', 'job=a');
    dw1.write('daemon_liveness_heartbeat', 'job=b');
    const auditBefore = readFileSync(auditPath);
    const tickBefore = readFileSync(tickPath);
    dw1.dispose();

    const dw2 = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile());
    dw2.write('turn_start', 'phase=second');
    dw2.write('turn_end', 'phase=second');
    dw2.write('daemon_liveness_heartbeat', 'job=c');
    dw2.write('daemon_liveness_heartbeat', 'job=d');
    dw2.dispose();

    const auditAfter = readFileSync(auditPath);
    const tickAfter = readFileSync(tickPath);
    expect(auditAfter.subarray(0, auditBefore.length).equals(auditBefore)).toBe(true);
    expect(tickAfter.subarray(0, tickBefore.length).equals(tickBefore)).toBe(true);

    const cases: Array<[string, string[]]> = [
      [auditPath, ['turn_start', 'turn_end', 'turn_start', 'turn_end']],
      [tickPath, [
        'daemon_liveness_heartbeat',
        'daemon_liveness_heartbeat',
        'daemon_liveness_heartbeat',
        'daemon_liveness_heartbeat',
      ]],
    ];
    for (const [file, expectedTypes] of cases) {
      const reader = createAuditReader(fs, file);
      try {
        const records: AuditRecord[] = [];
        for await (const rec of reader.read()) records.push(rec);
        expect(records).toHaveLength(4);
        expect(records.map(r => r.seq)).toEqual([1, 2, 1, 2]);
        expect(records.map(r => r.type)).toEqual(expectedTypes);
      } finally {
        reader.close();
      }
    }
  });

  // @verifies AuditLog-FILE-ROUTING
  it('per-file rotation is independent', () => {
    const fs = new NodeFileSystem({ baseDir: tmpDir });
    // 0.001 MB ≈ 1 KB — tick rotates quickly
    const dw = new DispatchingAuditWriter(fs, tmpDir, makeTypeToFile(), {
      maxSizeMb: 0.001,
    });

    // write a large payload to tick to trigger rotation
    const big = 'x'.repeat(300);
    for (let i = 0; i < 20; i++) {
      dw.write('daemon_liveness_heartbeat', `padding=${big}`);
    }

    // tick should have rotated (original + .bak), audit should not
    const files = readdirSync(tmpDir);
    const tickBaks = files.filter(f => f.startsWith('tick.tsv') && f.endsWith('.bak'));
    const auditBaks = files.filter(f => f.startsWith('audit.tsv') && f.endsWith('.bak'));

    expect(tickBaks.length).toBeGreaterThanOrEqual(1);
    expect(auditBaks.length).toBe(0);
  });
});
