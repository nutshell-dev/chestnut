import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { auditQueryCommand as auditQueryCommandImpl } from '../../src/cli/commands/audit-query.js';
import type { FileSystem } from '../../src/foundation/fs/types.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import * as path from 'path';
import * as fsSync from 'fs';
import { createTrackedTempDir, cleanupTempDir } from '../utils/temp.js';
import { makeAuditCommandDeps } from '../helpers/audit-command-deps.js';
import { createBufferedCliOutput, type BufferedCliOutput } from '../helpers/cli-output.js';

let buffered: BufferedCliOutput;
let originalChestnutRoot: string | undefined;

function makeMockFs(baseDir: string): FileSystem {
  return new NodeFileSystem({ baseDir }) as FileSystem;
}

describe('audit-query 0 result hint std-2 (phase 216 Step D)', () => {
  let tmpDir: string;
  let fsFactory: (baseDir: string) => FileSystem;
  let originalExitCode: number | undefined;

  beforeEach(async () => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    originalChestnutRoot = process.env.CHESTNUT_ROOT;
    tmpDir = await createTrackedTempDir('audit-query-hint-');
    process.env.CHESTNUT_ROOT = tmpDir;
    fsSync.mkdirSync(path.join(tmpDir, '.chestnut', 'claws', 'test-claw'), { recursive: true });
    fsSync.writeFileSync(path.join(tmpDir, '.chestnut', 'claws', 'test-claw', 'claw.json'), JSON.stringify({ id: 'test-claw', createdAt: new Date().toISOString() }));
    fsSync.writeFileSync(path.join(tmpDir, '.chestnut', 'claws', 'test-claw', 'audit.tsv'), [
      '2026-06-09T00:00:00.000Z\tseq=1\tturn_start',
      '2026-06-09T00:00:01.000Z\tseq=2\ttool_call_input\ttool_use_id=call_001\tstep=0\targs_size=12',
      '2026-06-09T00:00:02.000Z\tseq=3\ttool_result\ttool_use_id=call_001\tstep=0\tstatus=ok',
    ].join('\n') + '\n');

    fsFactory = (baseDir: string) => makeMockFs(baseDir);
    buffered = createBufferedCliOutput();
  });

  const auditQueryCommand = (
    _deps: { fsFactory: (baseDir: string) => FileSystem },
    opts: Parameters<typeof auditQueryCommandImpl>[1],
  ) => auditQueryCommandImpl(makeAuditCommandDeps(fsFactory, { output: buffered.output }), opts);

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = originalExitCode;
    if (originalChestnutRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = originalChestnutRoot;
    await cleanupTempDir(tmpDir);
  });

  it('0 result on tty: hint 2 line format + exit code 3', async () => {
    buffered = createBufferedCliOutput({ stderrIsTTY: true });
    await auditQueryCommand({ fsFactory }, {
      claw: 'test-claw',
      file: 'audit',
      step: 99,
    });
    expect(buffered.stdoutText()).toBe('');
    expect(buffered.stderrText()).toBe(
      "No audit rows match filter (--step 99) in claw 'test-claw'.\n(3 rows scanned)\n"
    );
    expect(process.exitCode).toBe(3);
  });

  it('0 result on pipe (non-tty): hint 1 line format + exit code 3', async () => {
    buffered = createBufferedCliOutput({ stderrIsTTY: false });
    await auditQueryCommand({ fsFactory }, {
      claw: 'test-claw',
      file: 'audit',
      step: 99,
    });
    expect(buffered.stdoutText()).toBe('');
    expect(buffered.stderrText()).toBe(
      "No audit rows match filter (--step 99) in claw 'test-claw'. (3 rows scanned)\n"
    );
    expect(process.exitCode).toBe(3);
  });

  it('--no-hint suppresses stderr but still exits 3', async () => {
    buffered = createBufferedCliOutput({ stderrIsTTY: true });
    await auditQueryCommand({ fsFactory }, {
      claw: 'test-claw',
      file: 'audit',
      step: 99,
      noHint: true,
    });
    expect(buffered.stdoutText()).toBe('');
    expect(buffered.stderrText()).toBe('');
    expect(process.exitCode).toBe(3);
  });

  it('N>0 match: 0 hint emit + exit code 0', async () => {
    buffered = createBufferedCliOutput({ stderrIsTTY: true });
    await auditQueryCommand({ fsFactory }, {
      claw: 'test-claw',
      file: 'audit',
      step: 0,
    });
    expect(buffered.stdoutText()).not.toBe('');
    expect(buffered.stderrText()).toBe('');
    expect(process.exitCode).toBeUndefined();
  });

  it('multi-filter formatter 0 match exits 3', async () => {
    buffered = createBufferedCliOutput({ stderrIsTTY: false });
    await auditQueryCommand({ fsFactory }, {
      claw: 'test-claw',
      file: 'audit',
      step: 1,
      toolUseId: 'call_001',
    });
    expect(buffered.stderrText()).toEqual(
      expect.stringContaining('(--step 1 --tool-use-id call_001)')
    );
    expect(process.exitCode).toBe(3);
  });

  it('no filter (audit query --claw test-claw alone) 0 match still emits hint with (no filter) and exits 3', async () => {
    buffered = createBufferedCliOutput({ stderrIsTTY: false });
    // Use a different claw with empty audit file
    fsSync.mkdirSync(path.join(tmpDir, '.chestnut', 'claws', 'empty-claw'), { recursive: true });
    fsSync.writeFileSync(path.join(tmpDir, '.chestnut', 'claws', 'empty-claw', 'claw.json'), JSON.stringify({ id: 'empty-claw', createdAt: new Date().toISOString() }));
    fsSync.writeFileSync(path.join(tmpDir, '.chestnut', 'claws', 'empty-claw', 'audit.tsv'), '');

    await auditQueryCommand({ fsFactory }, {
      claw: 'empty-claw',
      file: 'audit',
    });
    expect(buffered.stderrText()).toEqual(
      expect.stringContaining('(no filter)')
    );
    expect(process.exitCode).toBe(3);
  });
});

describe('audit-query `--no-hint` commander wire (phase 219 Step A)', () => {
  let tmpDir: string;
  let fsFactory: (baseDir: string) => FileSystem;
  let originalExitCode: number | undefined;

  beforeEach(async () => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    originalChestnutRoot = process.env.CHESTNUT_ROOT;
    tmpDir = await createTrackedTempDir('audit-query-hint-wire-');
    process.env.CHESTNUT_ROOT = tmpDir;
    fsSync.mkdirSync(path.join(tmpDir, '.chestnut', 'claws', 'test-claw'), { recursive: true });
    fsSync.writeFileSync(path.join(tmpDir, '.chestnut', 'claws', 'test-claw', 'claw.json'), JSON.stringify({ id: 'test-claw', createdAt: new Date().toISOString() }));
    fsSync.writeFileSync(path.join(tmpDir, '.chestnut', 'claws', 'test-claw', 'audit.tsv'), [
      '2026-06-09T00:00:00.000Z\tseq=1\tturn_start',
    ].join('\n') + '\n');

    fsFactory = (baseDir: string) => new NodeFileSystem({ baseDir });
    buffered = createBufferedCliOutput({ stderrIsTTY: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = originalExitCode;
    if (originalChestnutRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = originalChestnutRoot;
    await cleanupTempDir(tmpDir);
  });

  it('commander --no-X flag shape: --no-hint produces hint=false, not noHint (regression guard)', async () => {
    const prog = new Command();
    prog.option('--no-hint', 'Suppress hint');
    let captured: any;
    prog.action((opts) => { captured = opts; });
    await prog.parseAsync(['node', 'test', '--no-hint']);
    expect(captured).toHaveProperty('hint', false);
    expect(captured).not.toHaveProperty('noHint');
  });

  it('commander --no-X default: no flag → hint=true (regression guard)', async () => {
    const prog = new Command();
    prog.option('--no-hint', 'Suppress hint');
    let captured: any;
    prog.action((opts) => { captured = opts; });
    await prog.parseAsync(['node', 'test']);
    expect(captured).toHaveProperty('hint', true);
  });

  it('--no-hint through commander wire suppresses stderr but still exits 3 (end-to-end opts translation)', async () => {
    // Simulate what cli/index.ts does: parse with commander, then pass noHint: hint === false
    const prog = new Command();
    prog.option('--no-hint', 'Suppress 0 result hint to stderr');
    let actionCalled = false;
    prog.action(async (opts: { hint?: boolean }) => {
      actionCalled = true;
      await auditQueryCommandImpl(makeAuditCommandDeps(fsFactory, { output: buffered.output }), {
        claw: 'test-claw',
        file: 'audit',
        step: 99,
        noHint: opts.hint === false,
      });
    });
    await prog.parseAsync(['node', 'test', '--no-hint']);
    expect(actionCalled).toBe(true);
    expect(buffered.stdoutText()).toBe('');
    expect(buffered.stderrText()).toBe('');
    expect(process.exitCode).toBe(3);
  });

  it('default (no --no-hint) through commander wire emits hint and exits 3 (end-to-end opts translation)', async () => {
    const prog = new Command();
    prog.option('--no-hint', 'Suppress 0 result hint to stderr');
    let actionCalled = false;
    prog.action(async (opts: { hint?: boolean }) => {
      actionCalled = true;
      await auditQueryCommandImpl(makeAuditCommandDeps(fsFactory, { output: buffered.output }), {
        claw: 'test-claw',
        file: 'audit',
        step: 99,
        noHint: opts.hint === false,
      });
    });
    await prog.parseAsync(['node', 'test']);
    expect(actionCalled).toBe(true);
    expect(buffered.stdoutText()).toBe('');
    expect(buffered.stderrText()).toEqual(
      expect.stringContaining('No audit rows match filter')
    );
    expect(process.exitCode).toBe(3);
  });
});
