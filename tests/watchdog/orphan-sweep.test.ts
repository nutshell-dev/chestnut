/**
 * Watchdog orphan sweep — owner-record selection only (phase 2280 B08).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';

import { setAuditWriter, _resetWatchdogContextForTest } from '../../src/watchdog/watchdog-context.js';
import { WATCHDOG_AUDIT_EVENTS } from '../../src/watchdog/audit-events.js';
import { AuditWriter } from '../../src/foundation/audit/writer.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeProcessRefCaptureForTest } from '../helpers/process-ref-inspector.js';
import { encodeProcessEvidence } from '../../src/foundation/process-exec/process-evidence.js';
import type {
  TerminationCheckpoint,
  TerminationStep,
} from '../../src/foundation/process-exec/index.js';
import { sweepOrphanWatchdogs } from '../../src/watchdog/orphan-sweep.js';

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

const mocks = vi.hoisted(() => ({
  chestnutRoot: '',
  watchdogPid: null as number | null,
}));

vi.mock('../../src/foundation/claw-identity/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/index.js')>();
  return {
    ...actual,
    getChestnutRoot: () => mocks.chestnutRoot,
    getNamedSubrootDir: (name: string) => path.join(mocks.chestnutRoot, name),
  };
});

vi.mock('../../src/watchdog/watchdog-pid.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/watchdog/watchdog-pid.js')>();
  return { ...actual, getWatchdogPid: () => mocks.watchdogPid };
});

function evidence(tag: string) {
  return encodeProcessEvidence(Date.now(), [{ operation: 'test', outcome: tag }]);
}

function progress(checkpoint: string): TerminationStep {
  return {
    kind: 'progress',
    checkpoint: checkpoint as TerminationCheckpoint,
    next: { kind: 'advance' },
    evidence: evidence(checkpoint),
  };
}

function complete(outcome: 'gone' | 'still_alive'): TerminationStep {
  return {
    kind: 'complete',
    checkpoint: 'cp-2' as TerminationCheckpoint,
    outcome,
    evidence: evidence(outcome),
  };
}

function aliveProbe() {
  return { inspectProcessRef: vi.fn(() => ({ kind: 'alive' as const, evidence: evidence('alive') })) };
}

function ownerRecord(pid: number, schema: 1 | 2 = 2): Record<string, unknown> {
  const captured = makeProcessRefCaptureForTest(pid, 'Tue Nov 10 13:27:59 2026');
  return schema === 2
    ? {
        schema_version: 2,
        attempt_id: `attempt-${pid}`,
        owner_token: `token-${pid}`,
        pid,
        workspace_root: path.dirname(mocks.chestnutRoot),
        created_at: '2026-11-29T00:00:00.000Z',
        process_ref: captured.value,
      }
    : {
        schema_version: 1,
        attempt_id: `attempt-${pid}`,
        owner_token: `token-${pid}`,
        pid,
        workspace_root: path.dirname(mocks.chestnutRoot),
        created_at: '2026-11-29T00:00:00.000Z',
        process_start_time: 'Tue Nov 10 13:27:59 2026',
      };
}

function writeOwner(generation: 'candidates' | 'retired', record: Record<string, unknown>): void {
  const dir = path.join(mocks.chestnutRoot, 'watchdog', generation, String(record.attempt_id));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify(record), 'utf8');
}

describe('watchdog orphan sweep — owner records only', () => {
  let tmpDir: string;
  let chestnutDir: string;
  let auditWriter: AuditWriter;
  let auditSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _resetWatchdogContextForTest();
    // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
    tmpDir = path.join(os.tmpdir(), `wd-sweep-${randomUUID()}`);
    chestnutDir = path.join(tmpDir, '.chestnut');
    fs.mkdirSync(chestnutDir, { recursive: true });
    mocks.chestnutRoot = chestnutDir;
    mocks.watchdogPid = null;
    auditWriter = new AuditWriter(new NodeFileSystem({ baseDir: chestnutDir }), 'audit.tsv', null);
    setAuditWriter(auditWriter);
    auditSpy = vi.spyOn(auditWriter, 'write');
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('sweeps retired owner records and audits the killed pids', async () => {
    writeOwner('retired', ownerRecord(2000));
    writeOwner('retired', ownerRecord(3000));

    const result = await sweepOrphanWatchdogs(fsFactory, { excludePid: null }, {
      dispositionAdapters: {
        begin: () => progress('cp-1'),
        advance: async () => complete('gone'),
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    });

    expect(result).toMatchObject({ kind: 'clear', killed: [2000, 3000], failures: [] });
    expect(auditSpy).toHaveBeenCalledWith(
      WATCHDOG_AUDIT_EVENTS.ORPHAN_SWEEP_KILLED,
      expect.stringContaining('count=2'),
      expect.stringContaining('pids=2000,3000'),
      expect.anything(),
    );
  });

  it('skips the current owner and in-flight candidates without signalling', async () => {
    writeOwner('retired', ownerRecord(2000));
    writeOwner('candidates', ownerRecord(3000));
    mocks.watchdogPid = 2000;
    const begin = vi.fn(() => progress('cp-1'));

    const result = await sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: { begin, inspectDeps: aliveProbe() },
    });

    expect(result).toMatchObject({ kind: 'clear', killed: [] });
    expect([...result.skipped].sort((left, right) => left - right)).toEqual([2000, 3000]);
    expect(begin).not.toHaveBeenCalled();
  });

  it('fails closed on malformed generation records without any signal', async () => {
    const dir = path.join(chestnutDir, 'watchdog', 'retired', 'broken');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'owner.json'), '{broken', 'utf8');
    const begin = vi.fn();

    const result = await sweepOrphanWatchdogs(fsFactory, {}, {
      dispositionAdapters: { begin, inspectDeps: aliveProbe() },
    });

    expect(result).toMatchObject({ kind: 'blocked', killed: [] });
    expect(result.failures[0]).toMatchObject({ stage: 'find' });
    expect(begin).not.toHaveBeenCalled();
  });

  it('reports a legacy owner record as unverified instead of synthesizing v1', async () => {
    writeOwner('retired', ownerRecord(2500, 1));
    const begin = vi.fn();

    const result = await sweepOrphanWatchdogs(fsFactory, { excludePid: null }, {
      dispositionAdapters: { begin, inspectDeps: aliveProbe() },
    });

    expect(result).toMatchObject({ kind: 'blocked', killed: [] });
    expect(result.failures[0]).toMatchObject({ pid: 2500, stage: 'observe' });
    expect(begin).not.toHaveBeenCalled();
  });

  it('keeps partial results when sibling dispositions disagree', async () => {
    writeOwner('retired', ownerRecord(2000));
    writeOwner('retired', ownerRecord(3000));

    const result = await sweepOrphanWatchdogs(fsFactory, { excludePid: null }, {
      dispositionAdapters: {
        begin: ref => progress(String(ref).includes('2000') ? 'ok' : 'blocked'),
        advance: async input => {
          const checkpoint = input.kind === 'continue' ? String(input.checkpoint) : '';
          return checkpoint.includes('blocked') ? complete('still_alive') : complete('gone');
        },
        inspectDeps: aliveProbe(),
        sleep: async () => {},
      },
    });

    expect(result.kind).toBe('partial');
    expect(result.killed).toEqual([2000]);
    expect(result.failures[0]).toMatchObject({ pid: 3000, stage: 'confirm' });
  });
});
