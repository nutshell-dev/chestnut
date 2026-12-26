/**
 * claw-status CLI command tests — phase 1472 Step C.
 *
 * Coverage:
 * - golden text path: empty claw → "no active contract / idle / not found / 0 files"
 * - --json path: structured output
 * - claw does not exist → CliError with `chestnut claw list` hint
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';
import { clawStatusCommand } from '../../../src/cli/commands/claw-status.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { CliError } from '../../../src/cli/errors.js';
import { getCliClawDir, getCliClawConfigPath } from '../../../src/cli/instance-root.js';
import { STATUS_AUDIT_EVENTS } from '../../../src/core/status-service/audit-events.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import { makeClawCommandDeps, type FakeClawCommandDeps } from '../../helpers/claw-command-deps.js';

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });

vi.mock('../../../src/cli/instance-root.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/instance-root.js')>();
  return {
    ...actual,
    getCliClawDir: vi.fn(),
    getCliClawConfigPath: vi.fn(),
  };
});
function makeAudit(): AuditLog & { events: [string, ...(string | number)[]][] } {
  const events: [string, ...(string | number)[]][] = [];
  return {
    __brand: 'AuditLog',
    write(type: string, ...cols: (string | number)[]) {
      events.push([type, ...cols]);
    },
    preview(s: string) {
      return s;
    },
    message(s: string) {
      return s;
    },
    summary(s: string) {
      return s;
    },
    events,
  } as unknown as AuditLog & { events: [string, ...(string | number)[]][] };
}

let currentAudit: ReturnType<typeof makeAudit>;
let lastActionDispose: ReturnType<typeof vi.fn>;

vi.mock('../../../src/assembly/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/assembly/index.js')>();
  const wrapDispose = <T extends { dispose: () => void }>(ctx: T): T => {
    const originalDispose = ctx.dispose;
    lastActionDispose = vi.fn(() => originalDispose());
    return { ...ctx, dispose: lastActionDispose };
  };
  return {
    ...actual,
    createContractActionContext: vi.fn(async (...args: Parameters<typeof actual.createContractActionContext>) =>
      wrapDispose(await actual.createContractActionContext(...args)),
    ),
    createMotionContractActionContext: vi.fn(async (...args: Parameters<typeof actual.createMotionContractActionContext>) =>
      wrapDispose(await actual.createMotionContractActionContext(...args)),
    ),
  };
});

vi.mock('../../../src/foundation/audit/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/foundation/audit/index.js')>();
  return {
    ...actual,
    createSystemAudit: vi.fn(() => {
      currentAudit = makeAudit();
      return currentAudit;
    }),
  };
});

describe('claw-status (phase 1472 Step C)', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let tmpRoot: string;
  let clawDir: string;
  const originalRoot = process.env.CHESTNUT_ROOT;
  let commandDeps: FakeClawCommandDeps;

  beforeEach(async () => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    tmpRoot = await createTrackedTempDir('claw-status-test-');
    clawDir = path.join(tmpRoot, '.chestnut', 'claws', 'foo');
    process.env.CHESTNUT_ROOT = tmpRoot;
    fs.mkdirSync(clawDir, { recursive: true });

    vi.mocked(getCliClawConfigPath).mockImplementation((name: string) => path.join('/tmp/chestnut/claws', name, 'config.yaml'));
    commandDeps = makeClawCommandDeps(fsFactory, {
      loadClaw: (configPath) => configPath.includes('/claws/foo/') ? ({} as never) : undefined,
    });
    vi.mocked(getCliClawDir).mockImplementation(() => clawDir);
  });

  afterEach(async () => {
    consoleLogSpy.mockRestore();
    if (originalRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = originalRoot;
    await cleanupTempDir(tmpRoot);
    vi.clearAllMocks();
  });

  it('empty claw → text output with idle / no-active / not-found', async () => {
    await clawStatusCommand(commandDeps, 'foo', {});
    expect(commandDeps.rootConfig.loadGlobal).toHaveBeenCalledTimes(1);
    expect(commandDeps.rootConfig.loadClaw).toHaveBeenCalledWith('/tmp/chestnut/claws/foo/config.yaml');

    const out = consoleLogSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain(`Claw: foo`);
    // phase 369 §4 (review-2026-06-13): 'string:' typeof leak → 'Dir:' 语义前缀
    expect(out).toContain(`Dir: ${path.resolve(clawDir)}`);
    expect(out).toContain('Contract: No active contract');
    expect(out).toContain('Tasks: idle');
    expect(out).toContain('MEMORY.md: Not found');
    expect(out).toContain('Clawspace: 0 files');
  });

  it('--json → structured output containing claw/clawDir/contract/tasks/storage', async () => {
    await clawStatusCommand(commandDeps, 'foo', { json: true });

    const out = consoleLogSpy.mock.calls.map((c) => String(c[0])).join('');
    const parsed = JSON.parse(out);
    expect(parsed.claw).toBe('foo');
    expect(parsed.clawDir).toBe(path.resolve(clawDir));
    expect(parsed.contract.type).toBe('no-active');
    expect(parsed.tasks.type).toBe('counts');
    expect(parsed.tasks.pending).toBe(0);
    expect(parsed.tasks.running).toBe(0);
    expect(parsed.storage.memoryMd.type).toBe('not-found');
    expect(parsed.storage.clawspace).toEqual({ type: 'count', files: 0 });
  });

  it('counts MEMORY.md size + clawspace files when present', async () => {
    fs.writeFileSync(path.join(clawDir, 'MEMORY.md'), 'x'.repeat(2048));
    fs.mkdirSync(path.join(clawDir, 'clawspace'), { recursive: true });
    fs.writeFileSync(path.join(clawDir, 'clawspace', 'a.md'), 'a');
    fs.writeFileSync(path.join(clawDir, 'clawspace', 'b.md'), 'b');

    await clawStatusCommand(commandDeps, 'foo', {});

    const out = consoleLogSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(out).toContain('MEMORY.md: 2.0KB');
    expect(out).toContain('Clawspace: 2 files');
  });

  it('rejects unknown claw with `chestnut claw list` hint', async () => {
    await expect(clawStatusCommand(commandDeps, 'nonexistent', {})).rejects.toThrow(
      /chestnut claw list/,
    );
    await expect(clawStatusCommand(commandDeps, 'nonexistent', {})).rejects.toThrow(CliError);
  });

  it('propagates claw config corruption/IO unchanged', async () => {
    const sentinel = new Error('claw config unreadable');
    commandDeps.rootConfig.loadClaw.mockImplementation(() => { throw sentinel; });
    await expect(clawStatusCommand(commandDeps, 'foo', {})).rejects.toBe(sentinel);
  });

  it('propagates global config corruption/IO unchanged', async () => {
    const sentinel = new Error('global config unreadable');
    commandDeps.rootConfig.loadGlobal.mockImplementation(() => { throw sentinel; });
    await expect(clawStatusCommand(commandDeps, 'foo', {})).rejects.toBe(sentinel);
    expect(commandDeps.rootConfig.loadClaw).not.toHaveBeenCalled();
  });

  it('writes TASK_RUNNING_ERROR audit when running dir fails', async () => {
    const eioErr = Object.assign(new Error('EIO'), { code: 'EIO' });
    const mockFs = {
      list: vi.fn().mockImplementation(async (dir: string) => {
        if (String(dir).includes('running')) throw eioErr;
        return [];
      }),
      exists: vi.fn().mockResolvedValue(false),
      read: vi.fn().mockRejectedValue(new Error('ENOENT')),
      existsSync: vi.fn().mockReturnValue(false),
      statSync: vi.fn(),
      readSync: vi.fn(),
      readBytesSync: vi.fn(),
      listSync: vi.fn().mockReturnValue([]),
      // The Phase 2284 action context consumes real canonical-path and
      // permission-checker capabilities even though this test only exercises reads.
      resolve: vi.fn((target: string) => path.resolve(target)),
      realpath: vi.fn((target: string) => fs.promises.realpath(target)),
      realpathSync: vi.fn((target: string) => fs.realpathSync(target)),
      writeAtomic: vi.fn(),
      append: vi.fn(),
    } as unknown as ReturnType<typeof fsFactory>;

    await clawStatusCommand(makeClawCommandDeps(() => mockFs), 'foo', {});

    const runningErrors = currentAudit.events.filter(
      (e) => e[0] === STATUS_AUDIT_EVENTS.TASK_RUNNING_ERROR,
    );
    expect(runningErrors.length).toBe(1);
    expect(runningErrors[0][1]).toMatch(/^error=/);
    // phase 1879 Step B / phase 2421 Step C: 错误审计写路径同样终态调用 action.dispose()（资源对称）
    expect(lastActionDispose).toHaveBeenCalledTimes(1);
  });

  it('phase 1879 Step B: 成功路径终态调用 action.dispose 恰好一次', async () => {
    await clawStatusCommand(commandDeps, 'foo', {});
    expect(lastActionDispose).toHaveBeenCalledTimes(1);
  });
});
