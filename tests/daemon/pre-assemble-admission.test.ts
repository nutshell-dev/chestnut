import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { PROCESS_GENERATION_ENV } from '../../src/foundation/process-manager/index.js';
import { createDaemonCommand } from '../../src/daemon/daemon.js';
import { createTrackedTempDirSync, untrackTempDir } from '../utils/temp.js';

const mocks = vi.hoisted(() => ({
  clawDir: '',
  auditWrite: vi.fn(),
  auditDispose: vi.fn(),
}));

vi.mock('../../src/foundation/claw-identity/instance-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/claw-identity/instance-paths.js')>();
  return {
    ...actual,
    getClawDir: () => mocks.clawDir,
    getNamedSubrootDir: () => mocks.clawDir,
    getClawConfigPath: () => path.join(mocks.clawDir, 'config.yaml'),
  };
});

vi.mock('../../src/core/claw-topology/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/claw-topology/index.js')>();
  return {
    ...actual,
    resolveClawDaemonDir: () => mocks.clawDir,
    createInternalSystemMotionAccess: () => ({ kind: 'test-access' }),
  };
});

vi.mock('../../src/foundation/audit/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/foundation/audit/index.js')>();
  return {
    ...actual,
    createSystemAudit: () => ({
      write: mocks.auditWrite,
      dispose: mocks.auditDispose,
    }),
  };
});

class ExitSignal extends Error {
  constructor(readonly code: number | null | undefined) {
    super(`process.exit(${String(code)})`);
    this.name = 'ExitSignal';
  }
}

const roots: string[] = [];

function makeCommand(admissionResult: unknown) {
  const register = vi.fn(async () => admissionResult);
  const assemble = vi.fn(async () => {
    throw new Error('assemble must not run before child admission succeeds');
  });
  const command = createDaemonCommand({
    fsFactory: (dir: string) => new NodeFileSystem({ baseDir: dir }),
    rootConfig: {
      loadGlobal: () => ({}) as never,
      loadClaw: () => ({}) as never,
    },
    assemble,
    auditEvents: {
      assembleFailed: 'assemble_failed',
      preRuntimeFailed: 'pre_runtime_failed',
      daemonStart: 'daemon_start',
      daemonCrash: 'daemon_crash',
    },
    childAdmission: { register: register as never },
  });
  return { command, register, assemble };
}

async function expectPreAssembleExit(command: () => Promise<void>): Promise<void> {
  await expect(command()).rejects.toBeInstanceOf(ExitSignal);
}

beforeEach(() => {
  mocks.clawDir = createTrackedTempDirSync('pre-assemble-admission-');
  roots.push(mocks.clawDir);
  process.env[PROCESS_GENERATION_ENV] = 'gen-pre-assemble';
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  delete process.env[PROCESS_GENERATION_ENV];
  while (roots.length > 0) {
    const root = roots.pop()!;
    untrackTempDir(root);
  }
});

describe('phase 2280 B03: daemon admission precedes business assembly', () => {
  it('aborts before assemble when the child arrival is rejected', async () => {
    const { command, register, assemble } = makeCommand({
      kind: 'rejected',
      stage: 'spawning_not_found',
      evidenceId: 'daemon_dir=test generation=gen-pre-assemble spawning=none',
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitSignal(code);
    }) as never);

    await expectPreAssembleExit(() => command('claw-a'));

    expect(register).toHaveBeenCalledTimes(1);
    expect(assemble).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.auditWrite).toHaveBeenCalledWith(
      'pre_runtime_failed',
      'stage=child_admission',
      'phase=preconstruct',
      'result=rejected',
      'detail_stage=spawning_not_found',
      expect.stringContaining('evidence='),
    );
    expect(mocks.auditDispose).toHaveBeenCalledTimes(1);
  });

  it('aborts before assemble when the arrival is blocked by a conflicting identity', async () => {
    const { command, register, assemble } = makeCommand({
      kind: 'blocked',
      stage: 'conflict',
      evidenceId: 'arrival_conflict:/tmp/claw/status/process/arrivals/gen/other.json',
    });

    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitSignal(code);
    }) as never);

    await expectPreAssembleExit(() => command('claw-a'));

    expect(register).toHaveBeenCalledTimes(1);
    expect(assemble).not.toHaveBeenCalled();
    expect(mocks.auditWrite).toHaveBeenCalledWith(
      'pre_runtime_failed',
      'stage=child_admission',
      'phase=preconstruct',
      'result=blocked',
      'detail_stage=conflict',
      expect.stringContaining('evidence='),
    );
  });
});
