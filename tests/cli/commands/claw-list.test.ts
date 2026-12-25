import { getCliChestnutRoot } from '../../../src/cli/instance-root.js';
/**
 * claw-list command tests (F4.7 / phase 845 Step C)
 *
 * Coverage: golden path + error path + edge case.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { testClawDaemonDir, testMotionDaemonDir } from '../../helpers/daemon-dir.js';
import { EXECUTION_INACTIVITY_TIMEOUT_MS } from '../../../src/core/event-loop/constants.js';
import * as fs from 'fs';
import * as path from 'path';
import { listCommand } from '../../../src/cli/commands/claw-list.js';
import { FAKE_LIVE_PID } from '../../helpers/test-pids.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { getGlobalConfigPath } from '../../../src/assembly/config/global-config-path.js';
import { createProcessManagerForCLI } from '../../../src/foundation/process-manager/factories.js';
import { formatRelativeTime, getLastActiveMs } from '../../../src/cli/commands/claw-shared.js';
import { aliveLiveness, absentLiveness } from '../../helpers/liveness-fixtures.js';
import { createDirContext } from '../../../src/foundation/audit/index.js';
import { createCliActionScope, setCurrentActionScope } from '../../../src/cli/action-scope.js';

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });
const loadGlobal = vi.fn();
const commandDeps = {
  fsFactory,
  rootConfig: { loadGlobal, loadClaw: vi.fn() },
};

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(),
    readdirSync: vi.fn(),
    readFileSync: vi.fn(),
    statSync: vi.fn(() => ({ mtime: new Date(), size: 0, isDirectory: () => true, isFile: () => true })),
    realpathSync: vi.fn((p: string) => p),
  };
});

vi.mock('../../../src/cli/instance-root.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/cli/instance-root.js')>();
  return {
    ...actual,
    getCliChestnutRoot: vi.fn(() => '/tmp/test-root'),
    getCliClawDir: vi.fn((id: string) => `/tmp/test-root/claws/${id}`),
    getCliNamedSubrootDir: vi.fn((name: string) => `/tmp/test-root/${name}`),
    getCliClawConfigPath: vi.fn((id: string) => `/tmp/test-root/claws/${id}/config.yaml`),
  };
});
vi.mock('../../../src/assembly/config/global-config-path.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/assembly/config/global-config-path.js')>();
  return {
    ...actual,
    getGlobalConfigPath: vi.fn(),
  };
});
vi.mock('../../../src/foundation/audit/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/foundation/audit/index.js')>()),
  createDirContext: vi.fn((deps: any) => ({ audit: { write: vi.fn() , preview: vi.fn((s: string) => s), message: vi.fn((s: string) => s), summary: vi.fn((s: string) => s)} })),
}));

vi.mock('../../../src/foundation/process-manager/factories.js', () => ({
  createProcessManagerForCLI: vi.fn((deps: any) => ({ liveness: vi.fn(), isAlive: vi.fn(), inspectSpawning: vi.fn() })),
}));

vi.mock('../../../src/cli/commands/claw-shared.js', () => ({
  formatRelativeTime: vi.fn((ms: number) => `${Math.floor(ms / 60000)}m`),
  getLastActiveMs: vi.fn().mockResolvedValue(Date.now() - EXECUTION_INACTIVITY_TIMEOUT_MS),
  LLM_OUTPUT_EVENTS: new Set(['thinking_delta', 'text_delta', 'tool_call']),
}));

describe('claw-list', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;
  let consoleErrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    loadGlobal.mockReset().mockReturnValue({});
    vi.mocked(getGlobalConfigPath).mockReturnValue('/tmp/chestnut/config.yaml');

    vi.mocked(createProcessManagerForCLI).mockReturnValue({
      liveness: vi.fn().mockReturnValue(absentLiveness()),
      isAlive: vi.fn().mockReturnValue(false),
      inspectSpawning: vi.fn().mockReturnValue({ status: 'none' }),
    } as any);

    vi.mocked(formatRelativeTime).mockImplementation((ms: number) => `${Math.floor(ms / 60000)}m`);
    vi.mocked(getLastActiveMs).mockResolvedValue(Date.now() - EXECUTION_INACTIVITY_TIMEOUT_MS);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists all claws with status', async () => {
    vi.mocked(createProcessManagerForCLI).mockReturnValue({
      liveness: vi.fn((dir: string) =>
        dir.includes('claw-a') ? aliveLiveness(FAKE_LIVE_PID) : absentLiveness(),
      ),
      isAlive: vi.fn((dir: string) => dir.includes('claw-a')),
      inspectSpawning: vi.fn().mockReturnValue({ status: 'none' }),
    } as any);

    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const sp = String(p);
      if (sp.endsWith('config.yaml')) return true;
      if (sp.includes('contract/active') || sp.includes('contract/paused')) return false;
      return true;
    });

    vi.mocked(fs.readdirSync).mockImplementation((p: fs.PathLike, options?: any) => {
      const sp = String(p);
      if (sp.endsWith('claws')) return ['claw-a', 'claw-b'].map(n => ({ name: n, isDirectory: () => true, isFile: () => false })) as any;
      if (sp.endsWith('outbox/pending')) return [] as any;
      if (sp.includes('contract')) return [] as any;
      throw new Error(`Unexpected readdirSync: ${sp}`);
    });

    await listCommand(commandDeps);

    const output = consoleLogSpy.mock.calls.flat().join('\n');
    // phase 1986 Step F：motion 作为普通一行（首位，topology enumerate 顺序）
    expect(output).toMatch(/motion .*stopped/);
    expect(output).toMatch(/claw-a.*running/);
    expect(output).toMatch(/claw-b.*stopped/);
    expect(output).toMatch(/Total: 3 claws \(1 running\)/);
  });

  it('handles 0 claws gracefully', async () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      // motion 未物化（<root>/motion 不存在）→ 不显示；claws/ 空 → 真正 0 claws
      if (String(p) === '/tmp/test-root/motion') return false;
      return true;
    });
    vi.mocked(fs.readdirSync).mockImplementation((p: fs.PathLike, options?: any) => {
      const sp = String(p);
      if (sp.endsWith('claws')) return [] as any;
      throw new Error(`Unexpected readdirSync: ${sp}`);
    });

    await listCommand(commandDeps);

    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('No claws'));
  });

  it('does not create the claws container from the read-only list path', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const ensureDirSpy = vi.spyOn(NodeFileSystem.prototype, 'ensureDirSync');

    await listCommand(commandDeps);

    expect(ensureDirSpy).not.toHaveBeenCalled();
    expect(consoleLogSpy).toHaveBeenCalledWith(expect.stringContaining('No claws'));
  });

  it('preserves spawning as a PID state in table and JSON output', async () => {
    vi.mocked(createProcessManagerForCLI).mockReturnValue({
      liveness: vi.fn().mockReturnValue(absentLiveness()),
      isAlive: vi.fn().mockReturnValue(false),
      inspectSpawning: vi.fn().mockReturnValue({ status: 'ok', generation: 'g1' }),
    } as any);
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const sp = String(p);
      if (sp.endsWith('config.yaml')) return true;
      if (sp.includes('contract/active') || sp.includes('contract/paused')) return false;
      return true;
    });
    vi.mocked(fs.readdirSync).mockImplementation((p: fs.PathLike) => {
      const sp = String(p);
      if (sp.endsWith('claws')) {
        return [{ name: 'claw-a', isDirectory: () => true, isFile: () => false }] as any;
      }
      if (sp.endsWith('outbox/pending') || sp.includes('contract')) return [] as any;
      throw new Error(`Unexpected readdirSync: ${sp}`);
    });

    await listCommand(commandDeps);
    expect(consoleLogSpy.mock.calls.flat().join('\n')).toMatch(/claw-a.*spawning/);

    consoleLogSpy.mockClear();
    await listCommand(commandDeps, { json: true });
    const parsed = JSON.parse(consoleLogSpy.mock.calls.flat().join('\n'));
    // phase 1986 Step F：claws[0] 为 motion，claw-a 顺移至 [1]
    expect(parsed.claws[0].name).toBe('motion');
    expect(parsed.claws[1].pid).toBe('spawning');
  });

  it('propagates RootConfig loadGlobal error outside the list body', async () => {
    const sentinel = new Error('config corrupt');
    loadGlobal.mockImplementation(() => {
      throw sentinel;
    });

    await expect(listCommand(commandDeps)).rejects.toBe(sentinel);
  });

  it('reports contract status and outbox count', async () => {
    vi.mocked(createProcessManagerForCLI).mockReturnValue({
      liveness: vi.fn().mockReturnValue(aliveLiveness(9999)),
      isAlive: vi.fn().mockReturnValue(true),
      inspectSpawning: vi.fn().mockReturnValue({ status: 'none' }),
    } as any);

    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const sp = String(p);
      if (sp.endsWith('config.yaml')) return true;
      // phase 1454 Step B: active scan now goes through listActiveContracts,
      // which probes the phase 1197 `.creating` claim marker per contract root.
      if (sp.endsWith('.creating')) return false;
      if (sp.includes('contract.yaml')) {
        return sp.includes('active/c1');
      }
      if (sp.includes('contract/active')) return true;
      if (sp.includes('contract/paused')) return false;
      return true;
    });

    vi.mocked(fs.readdirSync).mockImplementation((p: fs.PathLike, options?: any) => {
      const sp = String(p);
      if (sp.endsWith('claws')) return ['claw-c'].map(n => ({ name: n, isDirectory: () => true, isFile: () => false })) as any;
      if (sp.endsWith('outbox/pending')) return ['o1.md', 'o2.md', 'o3.md'].map(n => ({ name: n, isDirectory: () => false, isFile: () => true })) as any;
      if (sp.endsWith('contract/active')) {
        return [{ isDirectory: () => true, name: 'c1', isFile: () => false }] as any;
      }
      if (sp.endsWith('contract/paused')) {
        return [] as any;
      }
      if (sp.endsWith('c1')) return [] as any;
      throw new Error(`Unexpected readdirSync: ${sp}`);
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: fs.PathLike) => {
      const sp = String(p);
      if (sp.includes('contract.yaml')) return 'title: Test Contract\n' as any;
      throw new Error(`Unexpected readFileSync: ${sp}`);
    });

    await listCommand(commandDeps);

    const output = consoleLogSpy.mock.calls.flat().join('\n');
    expect(output).toMatch(/claw-c/);
    expect(output).toMatch(/running/);
    expect(output).toMatch(/active/);
    expect(output).toMatch(/Test Contract/); // active title via listActiveContracts
    expect(output).toMatch(/3\s+5m/); // outbox count 3, last active ~5m
  });

  it('outputs JSON when --json flag is passed', async () => {
    vi.mocked(createProcessManagerForCLI).mockReturnValue({
      liveness: vi.fn((dir: string) =>
        dir.includes('claw-a') ? aliveLiveness(FAKE_LIVE_PID) : absentLiveness(),
      ),
      isAlive: vi.fn((dir: string) => dir.includes('claw-a')),
      inspectSpawning: vi.fn().mockReturnValue({ status: 'none' }),
    } as any);

    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const sp = String(p);
      if (sp.endsWith('config.yaml')) return true;
      if (sp.includes('contract/active') || sp.includes('contract/paused')) return false;
      return true;
    });

    vi.mocked(fs.readdirSync).mockImplementation((p: fs.PathLike, options?: any) => {
      const sp = String(p);
      if (sp.endsWith('claws')) return ['claw-a', 'claw-b'].map(n => ({ name: n, isDirectory: () => true, isFile: () => false })) as any;
      if (sp.endsWith('outbox/pending')) return [] as any;
      if (sp.includes('contract')) return [] as any;
      throw new Error(`Unexpected readdirSync: ${sp}`);
    });

    await listCommand(commandDeps, { json: true });

    const output = consoleLogSpy.mock.calls.flat().join('\n');
    const parsed = JSON.parse(output);
    expect(Array.isArray(parsed.claws)).toBe(true);
    // phase 1986 Step F：motion 首位，普通 claw 行数不变
    expect(parsed.claws).toHaveLength(3);
    expect(parsed.claws[0].name).toBe('motion');
    expect(parsed.claws[0].status).toBe('stopped');
    expect(parsed.claws[1].name).toBe('claw-a');
    expect(parsed.claws[1].status).toBe('running');
    expect(parsed.claws[1].pid).toBe(12345);
    expect(typeof parsed.claws[1].last_active === 'string' || parsed.claws[1].last_active === null).toBe(true);
    if (parsed.claws[1].last_active !== null) {
      expect(parsed.claws[1].last_active).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    }
    expect(parsed.claws[2].name).toBe('claw-b');
    expect(parsed.claws[2].status).toBe('stopped');
    expect(parsed.claws[2].pid).toBeNull();
    expect(parsed.total).toBe(3);
    expect(parsed.running_count).toBe(1);
    expect(typeof parsed.as_of).toBe('string');
  });

  // phase 1151: claw list must ignore regular files in claws/ container and use topology enumeration
  it('ignores regular files in claws/ and only lists directory claws', async () => {
    vi.mocked(createProcessManagerForCLI).mockReturnValue({
      liveness: vi.fn().mockReturnValue(absentLiveness()),
      isAlive: vi.fn().mockReturnValue(false),
      inspectSpawning: vi.fn().mockReturnValue({ status: 'none' }),
    } as any);

    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const sp = String(p);
      if (sp.includes('.DS_Store/config.yaml')) {
        const err = Object.assign(new Error(`ENOTDIR: not a directory, access '${sp}'`), { code: 'ENOTDIR' });
        throw err;
      }
      if (sp.endsWith('config.yaml')) return true;
      if (sp.includes('contract/active') || sp.includes('contract/paused')) return false;
      return true;
    });

    vi.mocked(fs.readdirSync).mockImplementation((p: fs.PathLike, options?: any) => {
      const sp = String(p);
      if (sp.endsWith('claws')) {
        return [
          { name: 'claw-a', isDirectory: () => true, isFile: () => false },
          { name: '.DS_Store', isDirectory: () => false, isFile: () => true },
        ] as any;
      }
      if (sp.endsWith('outbox/pending')) return [] as any;
      if (sp.includes('contract')) return [] as any;
      throw new Error(`Unexpected readdirSync: ${sp}`);
    });

    await expect(listCommand(commandDeps)).resolves.not.toThrow();

    const output = consoleLogSpy.mock.calls.flat().join('\n');
    expect(output).toMatch(/claw-a/);
    expect(output).not.toMatch(/\.DS_Store/);
    // phase 1986 Step F：motion + claw-a
    expect(output).toMatch(/Total: 2 claws/);
  });
});

describe('phase 1879 Step D: listCommand audit 创建经 action scope', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  function makeScope() {
    const fakeAudit = {
      write: vi.fn(),
      preview: (s: string) => s,
      message: (s: string) => s,
      summary: (s: string) => s,
      dispose: vi.fn(),
    };
    vi.mocked(createDirContext).mockReset().mockReturnValue({ fs: {}, audit: fakeAudit } as any);
    const scope = createCliActionScope({ fsFactory });
    return { scope, fakeAudit };
  }

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    loadGlobal.mockReset().mockReturnValue({});
    setCurrentActionScope(null);
  });

  afterEach(() => {
    setCurrentActionScope(null);
    consoleLogSpy.mockRestore();
  });

  it('成功路径：命令 audit 经 scope（同 dir 复用一次创建）+ disposeAll 统一释放', async () => {
    const { scope, fakeAudit } = makeScope();
    vi.mocked(fs.existsSync).mockReturnValue(false);  // 无 claws 目录 → 空 catalog
    setCurrentActionScope(scope);
    try {
      // scope 预取 + 命令内 actionAuditFor 同 dir → 复用同一实例（仅创建一次）
      expect(scope.auditFor(getCliChestnutRoot())).toBe(fakeAudit);
      await listCommand(commandDeps, {});
    } finally {
      setCurrentActionScope(null);
    }
    expect(vi.mocked(createDirContext)).toHaveBeenCalledTimes(1);
    expect(fakeAudit.dispose).not.toHaveBeenCalled();

    await scope.disposeAll('completed');
    expect(fakeAudit.dispose).toHaveBeenCalledTimes(1);
  });

  it('错误路径：命令抛出后句柄仍由 scope 持有、disposeAll(\'error\') 释放', async () => {
    const { scope, fakeAudit } = makeScope();
    // audit 创建之后：claws 目录枚举抛 EIO → 命令失败（无外层 catch）
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readdirSync).mockImplementation(() => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    });

    setCurrentActionScope(scope);
    try {
      await expect(listCommand(commandDeps, {})).rejects.toThrow('EIO');
    } finally {
      setCurrentActionScope(null);
    }
    expect(vi.mocked(createDirContext)).toHaveBeenCalledTimes(1);
    expect(fakeAudit.dispose).not.toHaveBeenCalled();  // 命令自身不 dispose

    await scope.disposeAll('error');
    expect(fakeAudit.dispose).toHaveBeenCalledTimes(1);
  });
});
