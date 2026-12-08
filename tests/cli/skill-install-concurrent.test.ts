/**
 * Phase 1911 Step G — skill 多根复制一致提交（RACE-CLI-SKILL-MULTIROOT-COPY）
 *
 * 验收：
 * - user install：Motion 自有 skills（Phase 1929 Step D 起）与 dispatch 池两目标
 *   各自完整发布，无 claim/staging 残留，audit 只在两目标完成后发出；
 * - 并发同名不同版本安装：恰一 winner，loser typed 冲突，目录不混写；
 * - 崩溃窗口：holder 已死 + 同 payload → 自动恢复未完成目标；异 payload →
 *   显式冲突留证不覆盖；
 * - claw install：staging/swap 发布，消费者只见完整版本。
 *
 * Phase 1919 Step B：dispatch 目标改经 SkillVersions owner import 原子发布
 * （分支保存 + 条件 CAS），不再走目录 swap/marker/proof 协议——dispatch 侧无
 * 半落位/提交点窗口，marker/证据类验收落在仍走 swap 协议的 user/claw 目标上；
 * dispatch 读取断言一律经版本服务固定版本（live 目录不是读取权威）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { skillInstallUserCommand, skillInstallClawCommand } from '../../src/cli/commands/skill.js';
import { SkillSystem, SkillInstallationError, createSkillVersions } from '../../src/foundation/skill-system/index.js';
import { SKILL_PUBLISH_MARKER, SKILL_COMMIT_PROOF } from '../../src/foundation/skill-system/skill-paths.js';
import { CliError } from '../../src/cli/errors.js';
import { VersionStoreError } from '../../src/foundation/version-store/index.js';
import {
  decodeProcessRef,
  inspectProcessRef,
} from '../../src/foundation/process-exec/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { makeAudit } from '../helpers/audit.js';
import { wrapSkillVersions, withVersions } from '../helpers/skill-install-versions.js';

let testDir: string;
let originalRoot: string | undefined;
let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // eslint-disable-next-line chestnut-custom/no-bare-tempdir-in-tests
  testDir = path.join(os.tmpdir(), `.test-skill-install-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  fs.mkdirSync(testDir, { recursive: true });
  originalRoot = process.env.CHESTNUT_ROOT;
  process.env.CHESTNUT_ROOT = testDir;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  logSpy.mockRestore();
  vi.restoreAllMocks();
  if (originalRoot === undefined) delete process.env.CHESTNUT_ROOT;
  else process.env.CHESTNUT_ROOT = originalRoot;
  fs.rmSync(testDir, { recursive: true, force: true });
});

const fsFactory = (dir: string) => new NodeFileSystem({ baseDir: dir });
const deps = { fsFactory };

/** 工作流用例显式预算：真实 git/版本仓库操作，满载下可能超过 fast project 默认 15s。 */
const WORKFLOW_TEST_TIMEOUT_MS = 60_000;

function makeSkillSource(parent: string, version: string): string {
  const src = path.join(testDir, parent, 'myskill');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'SKILL.md'), `# myskill ${version}\n`);
  fs.writeFileSync(path.join(src, 'run.sh'), `echo ${version}\n`);
  return src;
}

// Phase 1929 Step D：user 目标 = Motion 自有 skills。
// Phase 1930 Step C：本地安装 claim/快照居实例内 `.chestnut/skill-install/local/`。
function userSkillDir(): string {
  return path.join(testDir, '.chestnut', 'motion', 'skills', 'myskill');
}
function dispatchSkillDir(): string {
  return path.join(testDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills', 'myskill');
}
function claimBaseDir(): string {
  return path.join(testDir, '.chestnut');
}
function claimParentDir(): string {
  return path.join(claimBaseDir(), 'skill-install', 'local');
}
function claimPath(): string {
  return path.join(claimParentDir(), '.myskill.installing');
}

function readVersion(dir: string): string {
  return fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8');
}

/**
 * Phase 1919 Step B：dispatch 已发布内容经版本服务固定版本读取——live 目录
 * （库根工作区）只是历史遗留投影，不是读取/写入权威。
 */
async function dispatchVersions() {
  const clawspace = path.join(testDir, '.chestnut', 'motion', 'clawspace');
  return createSkillVersions({
    repositoryDir: path.join(clawspace, 'dispatch-skills'),
    workspaceParent: path.join(clawspace, '.dispatch-workspaces'),
    stateDir: path.join(clawspace, '.dispatch-version-state'),
    fsFactory,
    audit: makeAudit().audit,
  });
}

async function readDispatchPublished(skill = 'myskill'): Promise<string> {
  return (await dispatchVersions()).loadPublished(skill);
}

/**
 * dispatch 发布中途崩溃注入：真实版本服务照常迁移/开启，仅 importSkill 抛错；
 * 恢复使用真实工厂（安装 owner 内部不再接受 caller 业务 callback）。
 */
function crashDispatchPublish(): ReturnType<typeof wrapSkillVersions> {
  return wrapSkillVersions((real) => withVersions(real, {
    importSkill: async () => { throw new Error('simulated crash at dispatch publish'); },
  }));
}

/** The real import and published CAS complete before the owner acknowledgement fails. */
function crashAfterDispatchPublish(): ReturnType<typeof wrapSkillVersions> {
  return wrapSkillVersions((real) => withVersions(real, {
    importSkill: async (input) => {
      await real.importSkill(input);
      throw new Error('simulated crash after dispatch publish');
    },
  }));
}

/**
 * owner 失败经 CLI 包装后，原始 cause 位于 SkillInstallationError.cause：
 * 断言注入对象仍是可追踪的原始失败（不因 owner 包装丢失）。
 */
function expectOwnerCause(
  error: unknown,
  injected: unknown,
  kind?: SkillInstallationError['kind'],
): void {
  expect(error).toBeInstanceOf(CliError);
  const ownerCause = (error as CliError).cause;
  expect(ownerCause).toBeInstanceOf(SkillInstallationError);
  if (kind !== undefined) expect((ownerCause as SkillInstallationError).kind).toBe(kind);
  expect((ownerCause as SkillInstallationError).cause).toBe(injected);
}

/**
 * 安装并注入 dispatch 发布崩溃；spy 只覆盖本次命令，恢复调用仍走真实版本服务
 * （与旧 extraDeps 仅对单次调用生效的语义一致）。
 */
async function installWithDispatchCrash(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  src: string,
): Promise<void> {
  const spy = crashDispatchPublish();
  try {
    await skillInstallUserCommand(deps, src);
  } finally {
    spy.mockRestore();
  }
}

describe('skill install target occupancy (phase 1912 Step D)', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  it('absent 目标并发出现占位：mkdirExclusive 冲突，不替换不混入', async () => {
    const src = makeSkillSource('a', 'vX');
    const userParent = path.dirname(userSkillDir());
    // 占位裁决前外部抢先建空目录 → mkdirExclusiveSync EEXIST → typed 冲突
    const racingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(userParent)) {
        const origMkdir = real.mkdirExclusiveSync.bind(real);
        real.mkdirExclusiveSync = (p: string) => {
          if (p === 'myskill') fs.mkdirSync(path.join(userParent, 'myskill'), { recursive: true });
          return origMkdir(p);
        };
      }
      return real;
    };

    await expect(skillInstallUserCommand({ fsFactory: racingFactory }, src))
      .rejects.toThrow(/appeared concurrently/);

    // 外部空占位原样保留，未混入我们的文件
    expect(fs.readdirSync(userSkillDir())).toEqual([]);
  });

  it('existing 目标让位窗口被外部重建：还原旧版 + 冲突留证', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');

    // 更新安装：旧版 rename 入 trash 后，外部立刻重建空目标目录
    const srcV2 = makeSkillSource('b', 'v2');
    const userParent = path.dirname(userSkillDir());
    let moved = false;
    const racingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(userParent)) {
        const origMoveDir = real.moveDir.bind(real);
        real.moveDir = async (from: string, to: string) => {
          const r = await origMoveDir(from, to);
          if (from === 'myskill' && to.startsWith('.skill-trash-') && !moved) {
            moved = true;
            fs.mkdirSync(path.join(userParent, 'myskill'));
          }
          return r;
        };
      }
      return real;
    };

    await expect(skillInstallUserCommand({ fsFactory: racingFactory }, srcV2))
      .rejects.toThrow(/recreated externally/);

    // 旧版还原，外部空占位被还原替换；内容仍是 v1
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
  });
});

describe('skill install multi-root consistent commit (phase 1911 Step G)', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  it('user install：两目标完整发布、无残留、audit 在完成后一次', async () => {
    const src = makeSkillSource('a', 'v1');
    const audit = { write: vi.fn() };

    await skillInstallUserCommand(deps, src, { audit: audit as never });

    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(fs.existsSync(claimPath())).toBe(false);
    for (const parent of [path.dirname(userSkillDir()), path.dirname(dispatchSkillDir())]) {
      expect(fs.readdirSync(parent).filter((n) => n.startsWith('.skill-'))).toEqual([]);
    }
    // Phase 1919 Step B：版本服务自有事件经同一 sink；CLI 安装完成回执仍恰一次
    const installAudits = audit.write.mock.calls.filter((c: unknown[]) => c[0] === 'cli_skill_install');
    expect(installAudits).toHaveLength(1);
    expect(installAudits[0]).toEqual(['cli_skill_install', 'mode=user', 'skill=myskill']);
  });

  it('并发同名不同版本安装：恰一 winner，loser 冲突，目录为单一完整版本', async () => {
    const srcA = makeSkillSource('a', 'vA');
    const srcB = makeSkillSource('b', 'vB');

    const results = await Promise.allSettled([
      skillInstallUserCommand(deps, srcA),
      skillInstallUserCommand(deps, srcB),
    ]);

    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    // loser 的合法失败语义两类：per-skill claim 冲突（in progress/conflict），或
    // 版本库首次建立的并发初始化互斥 fail-closed（Phase 1919 Step B open 锁：
    // 锁释放后 probe 瞬时失败/超时 → loud repo_init_failed，站点保留）
    // Phase 1995 Step C：typed 断言优先——repo_init_failed 是 owner（VersionStore.open）
    // 的 typed 分类，git config 文件锁竞争（could not lock config file ...: File exists）
    // 只是其 message 形态之一（version-store.ts git config 分支）；不再只靠 message 子串。
    // claim conflict message fallback 保留，覆盖 per-skill claim 冲突路径。
    const reason = (failed[0] as PromiseRejectedResult).reason as { message?: string; cause?: unknown };
    const claimConflict = /in progress|claim|conflict/i.test(reason.message ?? '');
    const repoInitFailed = reason instanceof VersionStoreError && reason.kind === 'repo_init_failed';
    const wrappedRepoInitFailed =
      reason.cause instanceof VersionStoreError && reason.cause.kind === 'repo_init_failed';
    expect(claimConflict || repoInitFailed || wrappedRepoInitFailed).toBe(true);

    // 两目标都是同一完整版本（不混写）
    const userVersion = readVersion(userSkillDir());
    expect(['# myskill vA\n', '# myskill vB\n']).toContain(userVersion);
    expect(await readDispatchPublished()).toBe(userVersion);
    const runSh = fs.readFileSync(path.join(userSkillDir(), 'run.sh'), 'utf-8');
    expect(runSh).toBe(userVersion.includes('vA') ? 'echo vA\n' : 'echo vB\n');
  });

  it('fresh 版本池目标不做普通目录 exists/hash 观察', async () => {
    const src = makeSkillSource('a', 'v1');
    const dispatchParent = path.dirname(dispatchSkillDir());
    let guardActive = true;
    const guardedFactory = (baseDir: string): FileSystem => {
      const real = fsFactory(baseDir);
      if (path.resolve(baseDir) === path.resolve(dispatchParent)) {
        const originalStat = real.stat.bind(real);
        real.stat = async (rel: string) => {
          if (guardActive && rel === 'myskill') throw new Error('version pool preState stat is forbidden');
          return originalStat(rel);
        };
      }
      if (path.resolve(baseDir) === path.resolve(dispatchSkillDir())) {
        const originalList = real.listSync.bind(real);
        real.listSync = (rel: string, options?: Parameters<FileSystem['listSync']>[1]) => {
          if (guardActive && rel === '.') throw new Error('version pool preState hash is forbidden');
          return originalList(rel, options);
        };
      }
      return real;
    };
    const poolSpy = wrapSkillVersions((real) => withVersions(real, {
      importSkill: async (input) => {
        guardActive = false;
        return real.importSkill(input);
      },
    }));
    try {
      await skillInstallUserCommand({ fsFactory: guardedFactory }, src);
    } finally {
      guardActive = false;
      poolSpy.mockRestore();
    }
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
  });

  it('崩溃窗口：holder 已死 + 同 payload → 恢复未完成目标并释放 claim', async () => {
    const src = makeSkillSource('a', 'v1');
    // 模拟崩溃：dispatch 版本发布中途（owner import 未决）→ claim 残留
    // （user=published，dispatch=publishing）
    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);

    // claim 残留、user 已发布、dispatch 未完成（intent 状态为据）
    expect(fs.existsSync(claimPath())).toBe(true);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    const crashedIntent = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    expect(crashedIntent.targets).toEqual([
      { id: 'user', state: 'published', preState: 'absent' },
      // Phase 1915 Step B：崩溃发生在 dispatch 发布中途 → publishing（区分
      // 「本 intent 已触碰该目标」与「尚未触碰」）；版本池不记录普通目录先态。
      { id: 'dispatch', state: 'publishing' },
    ]);

    // 模拟 holder 进程死亡（崩溃后 pid 不复存在）
    const claim = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimPath(), JSON.stringify(claim, null, 2));

    await skillInstallUserCommand(deps, src);

    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(fs.existsSync(claimPath())).toBe(false);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('resumed');
  });

  it('真实 dispatch 发布后回执故障：同 payload 恢复复用原 version，不二次发布', async () => {
    const src = makeSkillSource('a', 'v1');
    const spy = crashAfterDispatchPublish();
    try {
      await expect(skillInstallUserCommand(deps, src)).rejects.toThrow('simulated crash after dispatch publish');
    } finally {
      spy.mockRestore();
    }
    const version = (await (await dispatchVersions()).readPublished('myskill')).sourceVersion;
    expect(version).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.existsSync(claimPath())).toBe(true);
    const claim = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimPath(), JSON.stringify(claim, null, 2));

    await skillInstallUserCommand(deps, src);

    expect((await (await dispatchVersions()).readPublished('myskill')).sourceVersion).toBe(version);
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('崩溃窗口：holder 已死 + 异 payload → 显式冲突留证，不覆盖', async () => {
    const srcA = makeSkillSource('a', 'vA');
    await expect(
      installWithDispatchCrash(deps, srcA),
    ).rejects.toThrow();
    const claim = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    fs.writeFileSync(claimPath(), JSON.stringify(claim, null, 2));

    // 不同版本源重试 → 冲突，claim 证据保留，dispatch 未发布（无固定版本）
    const srcB = makeSkillSource('b', 'vB');
    await expect(skillInstallUserCommand(deps, srcB)).rejects.toThrow(/different source payload/);
    expect(fs.existsSync(claimPath())).toBe(true);
    await expect(readDispatchPublished()).rejects.toThrow(/no published version/);
    expect(readVersion(userSkillDir())).toBe('# myskill vA\n');
  });

  it('claw install：staged swap 发布完整版本；更新整体替换', async () => {
    // 先准备 dispatch 源（经 user install 协议产出）
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);

    const clawDir = path.join(testDir, '.chestnut', 'claws', 'bob');
    fs.mkdirSync(clawDir, { recursive: true });
    await skillInstallClawCommand(deps, 'bob', 'myskill');

    const clawSkill = path.join(clawDir, 'skills', 'myskill');
    expect(readVersion(clawSkill)).toBe('# myskill v1\n');
    expect(fs.existsSync(path.join(clawDir, 'skills', '.myskill.installing'))).toBe(false);

    // 更新：dispatch 源经 owner import 升级（live 目录不是写入口）后重装 → 整体替换为完整新版
    const srcV2 = makeSkillSource('b', 'v2');
    await skillInstallUserCommand(deps, srcV2);
    await skillInstallClawCommand(deps, 'bob', 'myskill');
    expect(readVersion(clawSkill)).toBe('# myskill v2\n');
    expect(fs.existsSync(path.join(clawSkill, 'run.sh'))).toBe(true); // 同源快照整体替换
  });
});


describe('skill install ProcessRef holder migration (Phase 2136)', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  it('persists and observes a live v1 holder without rewriting the claim', async () => {
    const src = makeSkillSource('a', 'v1');
    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);
    const raw = fs.readFileSync(claimPath(), 'utf8');
    const claim = JSON.parse(raw);
    expect(claim.holder).toMatchObject({ version: 1, capture: { kind: 'captured' } });
    expect(claim.process_start_time).toBeUndefined();
    const decoded = decodeProcessRef(claim.holder.capture.value);
    expect(decoded.kind, JSON.stringify(decoded)).toBe('decoded');
    if (decoded.kind !== 'decoded') throw new Error('expected decoded holder');
    expect(JSON.parse(decoded.value)).toMatchObject({ pid: process.pid });
    expect(inspectProcessRef(decoded.value)).toMatchObject({ kind: 'alive' });

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/observation=alive/);
    expect(fs.readFileSync(claimPath(), 'utf8')).toBe(raw);
  });

  it.each(['invalid', 'foreign', 'envelope'] as const)('keeps a %s new holder fail-closed without legacy PID fallback', async mode => {
    const src = makeSkillSource('a', 'v1');
    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);
    const claim = JSON.parse(fs.readFileSync(claimPath(), 'utf8'));
    claim.pid = 99999;
    if (mode === 'invalid') {
      claim.holder.capture.value = '{bad json';
    } else if (mode === 'foreign') {
      const reference = JSON.parse(claim.holder.capture.value);
      reference.source.hostname = `foreign-${reference.source.hostname}`;
      claim.holder.capture.value = JSON.stringify(reference);
    } else {
      claim.holder.capture = null;
    }
    const raw = JSON.stringify(claim, null, 2);
    fs.writeFileSync(claimPath(), raw);

    const expectedOutcome = mode === 'invalid'
      ? /observation=invalid/
      : mode === 'foreign' ? /observation=unknown/ : /observation=invalid_holder/;
    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(expectedOutcome);
    expect(fs.readFileSync(claimPath(), 'utf8')).toBe(raw);
  });

  it('persists legacy v0 gone evidence and one replacement capture before takeover', async () => {
    const src = makeSkillSource('a', 'v1');
    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);
    const legacy = JSON.parse(fs.readFileSync(claimPath(), 'utf8'));
    legacy.pid = 99999;
    delete legacy.process_start_time;
    delete legacy.holder;
    delete legacy.holder_observation;
    fs.writeFileSync(claimPath(), JSON.stringify(legacy, null, 2));

    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);

    const taken = JSON.parse(fs.readFileSync(claimPath(), 'utf8'));
    expect(taken.holder_observation).toMatchObject({
      raw: { version: 0, pid: 99999 },
      decoded: { kind: 'decoded' },
      observed: { kind: 'gone', reason: 'absent' },
      decision: 'takeover',
    });
    expect(taken.holder).toMatchObject({ version: 1, capture: { kind: 'captured' } });
    expect(JSON.parse(taken.holder.capture.value)).toMatchObject({ pid: process.pid });
    expect(taken.process_start_time).toBeUndefined();
    expect(JSON.parse(JSON.stringify(taken))).toEqual(taken);
  });
});


describe('skill 提交前可见性门控（Phase 1913 Step C：RACE-PUBLISH-PRECOMMIT-VISIBILITY）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  it('SKILL.md 先落位、引用文件未落位的崩溃窗口：SkillSystem 不注册半版本；恢复后注册完整版本', async () => {
    // manifest 按 localeCompare 排序：'SKILL.md' < 'zzz.sh'，SKILL.md 先落位
    // Phase 1919 Step B：swap/marker 提交协议仅剩 user 目标（dispatch 走 owner
    // import 原子发布），半版本门控验收落在 user 目标上。
    const src = path.join(testDir, 'a', 'myskill');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), '# myskill v1\n');
    fs.writeFileSync(path.join(src, 'zzz.sh'), 'echo v1\n');
    const userParent = path.dirname(userSkillDir());

    // 模拟崩溃：SKILL.md 落位后，第二文件 link 失败 —— 目标目录含
    // SKILL.md + marker，属半版本
    const crashingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(userParent)) {
        const origLink = real.linkExclusiveSync.bind(real);
        real.linkExclusiveSync = (from: string, to: string) => {
          if (to === 'myskill/zzz.sh') throw new Error('simulated crash mid-landing');
          return origLink(from, to);
        };
      }
      return real;
    };
    await expect(
      skillInstallUserCommand({ fsFactory: crashingFactory }, src),
    ).rejects.toThrow(/simulated crash/);

    // 半版本证据：SKILL.md 已落位 + 引用文件未落位 + marker 在（= 未提交）
    expect(fs.existsSync(path.join(userSkillDir(), 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(userSkillDir(), 'zzz.sh'))).toBe(false);
    expect(fs.existsSync(path.join(userSkillDir(), '.skill-publishing'))).toBe(true);

    // SkillSystem 读侧：不注册半版本 + audit 留证
    const auditCalls: string[][] = [];
    const registry = new SkillSystem(
      new NodeFileSystem({ baseDir: path.join(testDir, '.chestnut', 'motion') }),
      'skills',
      { write: (...args: string[]) => { auditCalls.push(args); } } as never,
    );
    await registry.loadAll();
    expect(registry.listMeta()).toEqual([]);
    expect(auditCalls.some(c => c[0] === 'skill_publish_in_progress_skipped')).toBe(true);

    // 死 holder 同 payload 恢复 → 提交 → registry 注册完整版本（dispatch 由 import 补齐）
    const claim = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimPath(), JSON.stringify(claim, null, 2));
    await skillInstallUserCommand(deps, src);

    expect(fs.existsSync(path.join(userSkillDir(), '.skill-publishing'))).toBe(false);
    expect(fs.readFileSync(path.join(userSkillDir(), 'zzz.sh'), 'utf-8')).toBe('echo v1\n');
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    await registry.loadAll();
    expect(registry.listMeta().map(m => m.name)).toEqual(['myskill']);
  });

  it('staging 目录（含完整 SKILL.md 副本）不被 registry 注册', async () => {
    const src = makeSkillSource('a', 'v1');
    const userParent = path.dirname(userSkillDir());
    await skillInstallUserCommand(deps, src);

    // 构造证据形态：staging 目录含完整副本（registry 只认非隐藏目录）
    const staging = path.join(userParent, '.skill-staging-test');
    fs.mkdirSync(staging, { recursive: true });
    fs.writeFileSync(path.join(staging, 'SKILL.md'), '# myskill v9\n');

    const registry = new SkillSystem(
      new NodeFileSystem({ baseDir: path.join(testDir, '.chestnut', 'motion') }),
      'skills',
      { write: () => {} } as never,
    );
    await registry.loadAll();
    // 只有正式目标注册；staging 不注册、不触发 duplicate
    expect(registry.listMeta().map(m => m.name)).toEqual(['myskill']);
  });
});


describe('skill target-local 独立提交与恢复（Phase 1915 Step B：RACE-SKILL-TARGET-PRECOMMIT）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  it('恢复不覆盖已提交后被用户编辑的目标（publishing + marker 缺席 → 只补登记）', async () => {
    const src = makeSkillSource('a', 'v2');
    // 模拟崩溃窗口：user 目标删 marker 提交完成、但 intent 登记 published 前崩溃
    // —— 对 claim 的首个「含 published 状态」写入抛错
    const crashFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(claimParentDir())) {
        const origWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (p: string, content: string) => {
          if (p.endsWith('.myskill.installing') && content.includes('"state": "published"')) {
            throw new Error('simulated crash after user target commit');
          }
          return origWrite(p, content);
        };
      }
      return real;
    };
    await expect(
      skillInstallUserCommand({ fsFactory: crashFactory }, src),
    ).rejects.toThrow(/simulated crash/);

    // 崩溃现场：user 目标已完整提交（committing 登记后删 marker、published
    // 登记前崩溃 → marker 缺席），intent 仍登记 committing
    expect(readVersion(userSkillDir())).toBe('# myskill v2\n');
    expect(fs.existsSync(path.join(userSkillDir(), '.skill-publishing'))).toBe(false);
    const crashedIntent = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    expect(crashedIntent.targets).toEqual([
      { id: 'user', state: 'committing', preState: 'absent', commitBranch: 'absent' },
      { id: 'dispatch', state: 'pending' },
    ]);

    // 用户合法 post-install 编辑 self 副本
    fs.writeFileSync(path.join(userSkillDir(), 'SKILL.md'), '# myskill USER-EDITED\n');

    // holder 死亡后恢复
    const claim = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimPath(), JSON.stringify(claim, null, 2));

    await skillInstallUserCommand(deps, src);

    // self 副本的用户编辑不被恢复覆盖；dispatch 按 source 补齐；claim 释放
    expect(readVersion(userSkillDir())).toBe('# myskill USER-EDITED\n');
    expect(await readDispatchPublished()).toBe('# myskill v2\n');
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('self 已提交即可被自身 registry 独立消费，即使 dispatch 仍 pending', async () => {
    const src = makeSkillSource('a', 'v1');
    // 崩溃：dispatch 版本发布中途 → user 已提交、dispatch 未发布
    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);

    // target-local：dispatch 未发布不影响 self 副本的消费
    const userRegistry = new SkillSystem(
      new NodeFileSystem({ baseDir: path.join(testDir, '.chestnut', 'motion') }),
      'skills',
      { write: () => {} } as never,
    );
    await userRegistry.loadAll();
    expect(userRegistry.listMeta().map((m) => m.name)).toEqual(['myskill']);

    // dispatch 侧仍门控（无固定版本 = 不可消费）
    await expect(readDispatchPublished()).rejects.toThrow(/no published version/);

    // 死 holder 恢复后 dispatch 独立补齐
    const claim = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimPath(), JSON.stringify(claim, null, 2));
    await skillInstallUserCommand(deps, src);
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
  });
});


describe('dispatch source snapshot（Phase 1915 Step C：RACE-DISPATCH-SOURCE-SNAPSHOT）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  function makeClaw(id: string): void {
    fs.mkdirSync(path.join(testDir, '.chestnut', 'claws', id), { recursive: true });
  }
  function clawSkillDir(id: string): string {
    return path.join(testDir, '.chestnut', 'claws', id, 'skills', 'myskill');
  }
  function clawClaimPath(id: string): string {
    return path.join(testDir, '.chestnut', 'claws', id, 'skills', '.myskill.installing');
  }
  function killHolder(claimFile: string): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }
  /** claw 首次落位崩溃 → claim + 持久快照 + 半落位目标（marker 在）残留。 */
  function clawCrashFactory(clawSkills: string): (baseDir: string) => FileSystem {
    return (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(clawSkills)) {
        real.linkExclusiveSync = () => { throw new Error('simulated crash at claw publish'); };
      }
      return real;
    };
  }

  it('Motion 交错编辑 live dispatch 目录 → claw 仍得固定版本一致字节（dirty live 不漏入）', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);
    makeClaw('bob');

    // Phase 1919 Step B：claw source = 版本服务固定版本物化投影；旧语义的
    // 「快照自一致复核重试收敛」由 committed view 构造性取代——live 目录的
    // 并发脏写绝不漏入 payload。
    const dispatchDir = dispatchSkillDir();
    fs.mkdirSync(dispatchDir, { recursive: true });
    fs.writeFileSync(path.join(dispatchDir, 'SKILL.md'), '# myskill DIRTY\n');
    fs.writeFileSync(path.join(dispatchDir, 'run.sh'), 'echo DIRTY\n');

    await skillInstallClawCommand(deps, 'bob', 'myskill');

    // 一致版本 = 发布时的固定版本 v1（绝不 SKILL.md v1 + run.sh v2 混合，也绝不漏入 DIRTY）
    expect(readVersion(clawSkillDir('bob'))).toBe('# myskill v1\n');
    expect(fs.readFileSync(path.join(clawSkillDir('bob'), 'run.sh'), 'utf-8')).toBe('echo v1\n');
    expect(fs.existsSync(clawClaimPath('bob'))).toBe(false);
    // 快照目录随成功发布清理
    expect(
      fs.readdirSync(path.dirname(clawSkillDir('bob'))).filter((n) => n.startsWith('.skill-')),
    ).toEqual([]);
  });

  it('source 持续变化 → 有界重试后 fail-closed typed，不发布不留垃圾', async () => {
    // Phase 1919 Step B：claw source 已是固定版本（不可 churn）；churn 防护的
    // 剩余 live-source 路径 = user install 的调用方 source 快照。
    const src = makeSkillSource('a', 'v1');
    let n = 0;
    const churnFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(src)) {
        const origRead = real.read.bind(real);
        real.read = async (p: string) => {
          const content = await origRead(p);
          if (p === 'SKILL.md') {
            n++;
            fs.writeFileSync(path.join(src, 'SKILL.md'), `# myskill churn-${n}\n`);
          }
          return content;
        };
      }
      return real;
    };

    await expect(
      skillInstallUserCommand({ fsFactory: churnFactory }, src),
    ).rejects.toThrow(/kept changing/);

    // 快照先于 claim：未拍成一致快照 → 无 claim、无目标、无快照残留
    expect(fs.existsSync(userSkillDir())).toBe(false);
    expect(fs.existsSync(claimPath())).toBe(false);
    expect(
      fs.readdirSync(claimParentDir()).filter((x) => x.startsWith('.skill-')),
    ).toEqual([]);
  });

  it('崩溃恢复复用持久快照：dispatch 事后被编辑，恢复仍完成编辑前一致版本；显式重装才升级', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);
    makeClaw('bob');

    const clawSkills = path.dirname(clawSkillDir('bob'));
    await expect(
      skillInstallClawCommand({ fsFactory: clawCrashFactory(clawSkills) }, 'bob', 'myskill'),
    ).rejects.toThrow(/simulated crash/);
    expect(fs.existsSync(clawClaimPath('bob'))).toBe(true);

    // Motion 升级 dispatch pool 到 v2（Phase 1919 Step B：经 owner import，live 目录不是写入口）
    const srcV2 = makeSkillSource('b', 'v2');
    await skillInstallUserCommand(deps, srcV2);

    killHolder(clawClaimPath('bob'));
    await skillInstallClawCommand(deps, 'bob', 'myskill');

    // 恢复完成的是快照锁定的编辑前完整版本（v1 一致），不混入 v2 字节
    expect(readVersion(clawSkillDir('bob'))).toBe('# myskill v1\n');
    expect(fs.readFileSync(path.join(clawSkillDir('bob'), 'run.sh'), 'utf-8')).toBe('echo v1\n');
    expect(fs.existsSync(clawClaimPath('bob'))).toBe(false);

    // 显式重装 = update 语义 → 升级到当前 dispatch 版本
    await skillInstallClawCommand(deps, 'bob', 'myskill');
    expect(readVersion(clawSkillDir('bob'))).toBe('# myskill v2\n');
    expect(fs.readFileSync(path.join(clawSkillDir('bob'), 'run.sh'), 'utf-8')).toBe('echo v2\n');
  });

  it('快照证据丢失 → 按 intent 固定 commit 重建恢复（Phase 1919 Step F），不读 live 不升级', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);
    makeClaw('bob');

    const clawSkills = path.dirname(clawSkillDir('bob'));
    await expect(
      skillInstallClawCommand({ fsFactory: clawCrashFactory(clawSkills) }, 'bob', 'myskill'),
    ).rejects.toThrow(/simulated crash/);

    // 快照证据丢失 + dispatch 升级（经 owner import 发布 v2）——Phase 1919 Step F：
    // schema-3 intent 固定了 sourceVersion，快照缺失按该 commit 重建（commit 不可变，
    // 重建字节即原 payload），旧「live manifest 校验冲突」语义仅适用无 sourceVersion
    // 的旧 intent；恢复不升级到最新、不回读 live。
    for (const n of fs.readdirSync(clawSkills).filter((x) => x.startsWith('.skill-srcsnap-'))) {
      fs.rmSync(path.join(clawSkills, n), { recursive: true, force: true });
    }
    const srcV2 = makeSkillSource('b', 'v2');
    await skillInstallUserCommand(deps, srcV2);

    killHolder(clawClaimPath('bob'));
    await skillInstallClawCommand(deps, 'bob', 'myskill');

    // 恢复完成固定版本 v1（半落位目标续传收敛），不混入/不升级到 v2
    expect(readVersion(clawSkillDir('bob'))).toBe('# myskill v1\n');
    expect(fs.readFileSync(path.join(clawSkillDir('bob'), 'run.sh'), 'utf-8')).toBe('echo v1\n');
    expect(fs.existsSync(clawClaimPath('bob'))).toBe(false);
    expect(fs.existsSync(path.join(clawSkillDir('bob'), '.skill-publishing'))).toBe(false);
  });
});


describe('dispatch source 协议工件边界（Phase 1916 Step B：RACE-DISPATCH-SOURCE-PROTOCOL-ARTIFACT）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  function makeClaw(id: string): void {
    fs.mkdirSync(path.join(testDir, '.chestnut', 'claws', id), { recursive: true });
  }
  function clawSkillDir(id: string): string {
    return path.join(testDir, '.chestnut', 'claws', id, 'skills', 'myskill');
  }
  function clawSkillsParent(id: string): string {
    return path.dirname(clawSkillDir(id));
  }

  it('source live 目录残留旧协议 marker → 固定版本读取不受影响，marker 不进 payload', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);
    makeClaw('bob');

    // Phase 1919 Step B：marker 是旧目录 swap 协议的工件。迁移后它不再参与任何
    // 读路径——claw source 是 committed 投影，live 目录 marker 字节构造性不进 payload。
    // （迁移边界上的旧活动 marker 阻断由 dispatch-version-root 迁移测试验收。）
    fs.mkdirSync(dispatchSkillDir(), { recursive: true });
    fs.writeFileSync(path.join(dispatchSkillDir(), SKILL_PUBLISH_MARKER), JSON.stringify({ source: 'x' }));

    await skillInstallClawCommand(deps, 'bob', 'myskill');

    // payload 完整干净：无 marker、无 claim/快照残留
    expect(readVersion(clawSkillDir('bob'))).toBe('# myskill v1\n');
    expect(fs.existsSync(path.join(clawSkillDir('bob'), SKILL_PUBLISH_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(clawSkillsParent('bob'), '.myskill.installing'))).toBe(false);
    expect(
      fs.readdirSync(clawSkillsParent('bob')).filter((n) => n.startsWith('.skill-')),
    ).toEqual([]);
    // source 侧 marker 证据原样保留（不由 consumer 删除）
    expect(fs.existsSync(path.join(dispatchSkillDir(), SKILL_PUBLISH_MARKER))).toBe(true);
  });

  it('复制窗口内 marker 出现（交错旧协议 publish）→ 固定版本 payload 不受影响', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);
    makeClaw('bob');

    // Phase 1919 Step B：快照复制自 committed 投影；复制窗口内 live 目录出现
    // marker（旧协议交错发布）不再触发丢弃重试——投影字节与 live 工件无关。
    const markerAbs = path.join(dispatchSkillDir(), SKILL_PUBLISH_MARKER);
    let copied = false;
    const racingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      const origRead = real.read.bind(real);
      real.read = async (p: string) => {
        const content = await origRead(p);
        if (p === 'SKILL.md' && !copied) {
          copied = true;
          fs.mkdirSync(dispatchSkillDir(), { recursive: true });
          fs.writeFileSync(markerAbs, JSON.stringify({ source: 'race' }));
        }
        return content;
      };
      return real;
    };

    await skillInstallClawCommand({ fsFactory: racingFactory }, 'bob', 'myskill');

    // claw 得到完整 payload，marker 不作为技能内容传播
    expect(copied).toBe(true); // 确实经历了复制窗口内 marker 出现
    expect(readVersion(clawSkillDir('bob'))).toBe('# myskill v1\n');
    expect(fs.readFileSync(path.join(clawSkillDir('bob'), 'run.sh'), 'utf-8')).toBe('echo v1\n');
    expect(fs.existsSync(path.join(clawSkillDir('bob'), SKILL_PUBLISH_MARKER))).toBe(false);
  });

  it('稳定 source 的用户合法隐藏文件（非协议保留名）照常进入 payload', async () => {
    const src = makeSkillSource('a', 'v1');
    // 用户 payload 中的普通隐藏文件（非 owner 保留名）不得被宽泛过滤吞掉
    fs.writeFileSync(path.join(src, '.env-example'), 'KEY=\n');
    await skillInstallUserCommand(deps, src);
    makeClaw('bob');

    await skillInstallClawCommand(deps, 'bob', 'myskill');

    expect(fs.readFileSync(path.join(clawSkillDir('bob'), '.env-example'), 'utf-8')).toBe('KEY=\n');
    expect(fs.existsSync(path.join(clawSkillDir('bob'), SKILL_PUBLISH_MARKER))).toBe(false);
  });
});


describe('target recovery 占有证据（Phase 1916 Step C：RACE-SKILL-RECOVERY-TARGET-IDENTITY）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  function killHolder(claimFile: string): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }
  /** claim 写入后、首个目标 publishing 登记时崩溃 → 所有 target 仍 pending。 */
  function crashBeforeTargetsFactory(): (baseDir: string) => FileSystem {
    let crashed = false;
    return (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(claimParentDir())) {
        const origWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (p: string, content: string) => {
          if (!crashed && p.endsWith('.myskill.installing') && content.includes('"state": "publishing"')) {
            crashed = true;
            throw new Error('simulated crash before target publish');
          }
          return origWrite(p, content);
        };
      }
      return real;
    };
  }

  it('pending target 崩溃后被外部新建空目录 → typed 冲突留证，外部目录原样保留', async () => {
    const src = makeSkillSource('a', 'v1');
    await expect(
      skillInstallUserCommand({ fsFactory: crashBeforeTargetsFactory() }, src),
    ).rejects.toThrow(/simulated crash/);

    // 崩溃窗口后外部新建空目录（非本 intent 占有）
    fs.mkdirSync(userSkillDir(), { recursive: true });
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/identity cannot be proven/);

    // 外部目录字节不变；claim/intent 证据保留
    expect(fs.readdirSync(userSkillDir())).toEqual([]);
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('pending target（合法 update 目标）崩溃后被外部编辑 → 冲突不覆盖，字节保留', async () => {
    const srcV1 = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, srcV1);

    const srcV2 = makeSkillSource('b', 'v2');
    await expect(
      skillInstallUserCommand({ fsFactory: crashBeforeTargetsFactory() }, srcV2),
    ).rejects.toThrow(/simulated crash/);

    // 崩溃后 user 目标内容被外部改变（preState 不再相符）
    // （Phase 1919 Step B：身份判读验收落在仍走 swap 协议的 user 目标；dispatch
    // 的版本身份锚是 git 历史，live 字节编辑不构成身份证据）
    fs.writeFileSync(path.join(userSkillDir(), 'SKILL.md'), '# externally-changed\n');
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, srcV2)).rejects.toThrow(/identity cannot be proven/);

    // 外部字节不被恢复覆盖；证据保留
    expect(fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'), 'utf-8')).toBe('# externally-changed\n');
    expect(fs.existsSync(claimPath())).toBe(true);
    // dispatch 已发布的 v1 不被崩溃的 v2 intent 覆盖
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
  });

  it('publishing target 被外部替换成无 marker 目录 → 不误判已提交，typed 冲突留证', async () => {
    const src = makeSkillSource('a', 'v1');
    // 崩溃：user 目标落位中途（marker 在场、本 intent 占有）——Phase 1919 Step B
    // 起占有判读验收在 user 目标（dispatch 由 owner import 原子发布，无半落位窗口）
    const userParent = path.dirname(userSkillDir());
    const crashingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(userParent)) {
        real.linkExclusiveSync = () => { throw new Error('simulated crash mid-landing'); };
      }
      return real;
    };
    await expect(
      skillInstallUserCommand({ fsFactory: crashingFactory }, src),
    ).rejects.toThrow(/simulated crash/);

    // 外部删除半成品占位，重建无 marker 的目录（内容既非 manifest 亦非 preState）
    fs.rmSync(userSkillDir(), { recursive: true, force: true });
    fs.mkdirSync(userSkillDir(), { recursive: true });
    fs.writeFileSync(path.join(userSkillDir(), 'SKILL.md'), '# external-replacement\n');
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/identity cannot be proven/);

    // 外部目录不被覆盖、不被误接受；claim 保留待显式处置
    expect(fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'), 'utf-8')).toBe('# external-replacement\n');
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('publishing target 的 marker installId 不符（非本 intent 占有）→ typed 冲突留证', async () => {
    const src = makeSkillSource('a', 'v1');
    const userParent = path.dirname(userSkillDir());
    const crashingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(userParent)) {
        real.linkExclusiveSync = () => { throw new Error('simulated crash mid-landing'); };
      }
      return real;
    };
    await expect(
      skillInstallUserCommand({ fsFactory: crashingFactory }, src),
    ).rejects.toThrow(/simulated crash/);

    // marker 在场但 installId 被改写（占有证据不符）
    const markerAbs = path.join(userSkillDir(), SKILL_PUBLISH_MARKER);
    const marker = JSON.parse(fs.readFileSync(markerAbs, 'utf-8'));
    marker.installId = 'someone-else';
    fs.writeFileSync(markerAbs, JSON.stringify(marker, null, 2));
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/identity cannot be proven/);
    expect(fs.existsSync(markerAbs)).toBe(true);
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('committing + 本方 marker 在场（提交点崩溃）→ 恢复完成提交：删 marker、目标完整可消费', async () => {
    const src = makeSkillSource('a', 'v1');
    // 崩溃：user 目标提交点（committing 已登记、删 marker 时失败）
    // （Phase 1919 Step B：提交点恢复验收在 user 目标；dispatch 由 import 原子发布）
    const userParent = path.dirname(userSkillDir());
    let crashed = false;
    const crashingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(userParent)) {
        const origDelete = real.deleteSync.bind(real);
        real.deleteSync = (p: string) => {
          if (!crashed && p === `myskill/${SKILL_PUBLISH_MARKER}`) {
            crashed = true;
            throw new Error('simulated crash at commit point');
          }
          return origDelete(p);
        };
      }
      return real;
    };
    await expect(
      skillInstallUserCommand({ fsFactory: crashingFactory }, src),
    ).rejects.toThrow(/simulated crash/);

    const crashedIntent = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    expect(crashedIntent.targets).toEqual([
      { id: 'user', state: 'committing', preState: 'absent', commitBranch: 'absent' },
      { id: 'dispatch', state: 'pending' },
    ]);
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_PUBLISH_MARKER))).toBe(true);

    killHolder(claimPath());
    await skillInstallUserCommand(deps, src);

    // commit-finish：marker 删除 = 提交完成；registry 可消费完整版本
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_PUBLISH_MARKER))).toBe(false);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(fs.existsSync(claimPath())).toBe(false);
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    const registry = new SkillSystem(
      new NodeFileSystem({ baseDir: path.join(testDir, '.chestnut', 'motion') }),
      'skills',
      { write: () => {} } as never,
    );
    await registry.loadAll();
    expect(registry.listMeta().map((m) => m.name)).toEqual(['myskill']);
  });

  it('committing + marker 在场但落位证据已破坏 → commit-finish 拒绝，冲突留证', async () => {
    const src = makeSkillSource('a', 'v1');
    const userParent = path.dirname(userSkillDir());
    let crashed = false;
    const crashingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(userParent)) {
        const origDelete = real.deleteSync.bind(real);
        real.deleteSync = (p: string) => {
          if (!crashed && p === `myskill/${SKILL_PUBLISH_MARKER}`) {
            crashed = true;
            throw new Error('simulated crash at commit point');
          }
          return origDelete(p);
        };
      }
      return real;
    };
    await expect(
      skillInstallUserCommand({ fsFactory: crashingFactory }, src),
    ).rejects.toThrow(/simulated crash/);

    // 提交点崩溃后落位证据被外部破坏（额外文件混入）
    fs.writeFileSync(path.join(userSkillDir(), 'external.txt'), 'x');
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/landing evidence is broken/);

    // marker 仍在（未提交），证据保留
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_PUBLISH_MARKER))).toBe(true);
    expect(fs.existsSync(claimPath())).toBe(true);
  });
});

describe('committing absent 目标身份（Phase 1916 Step C follow-up：RACE-SKILL-COMMITTING-ABSENT-IDENTITY）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  function killHolder(claimFile: string): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }
  /**
   * 崩溃窗口：user 目标删 marker 提交完成（committing+absent、marker 缺席、
   * post-commit 证据在场）、published 登记前崩溃 → 对首个含 published 的
   * claim 写入抛错。
   */
  function crashAfterCommitFactory(): (baseDir: string) => FileSystem {
    return (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(claimParentDir())) {
        const origWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (p: string, content: string) => {
          if (p.endsWith('.myskill.installing') && content.includes('"state": "published"')) {
            throw new Error('simulated crash after commit, before published registration');
          }
          return origWrite(p, content);
        };
      }
      return real;
    };
  }
  /** 构造崩溃现场：user 目标 committing+absent、marker 缺席、证据在场。 */
  async function crashAfterCommit(src: string): Promise<void> {
    await expect(
      skillInstallUserCommand({ fsFactory: crashAfterCommitFactory() }, src),
    ).rejects.toThrow(/simulated crash/);
    const crashedIntent = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    expect(crashedIntent.targets).toEqual([
      { id: 'user', state: 'committing', preState: 'absent', commitBranch: 'absent' },
      { id: 'dispatch', state: 'pending' },
    ]);
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_PUBLISH_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_COMMIT_PROOF))).toBe(true);
  }

  it('提交点证据相符 + 用户合法编辑 → 补登记 published，编辑不覆盖、证据随登记清理', async () => {
    const src = makeSkillSource('a', 'v1');
    await crashAfterCommit(src);

    // 用户合法 post-install 编辑（证据不核验 payload hash）
    fs.writeFileSync(path.join(userSkillDir(), 'SKILL.md'), '# myskill USER-EDITED\n');
    killHolder(claimPath());

    await skillInstallUserCommand(deps, src);

    expect(readVersion(userSkillDir())).toBe('# myskill USER-EDITED\n');
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(fs.existsSync(claimPath())).toBe(false);
    // published 登记后证据使命结束，目标根无协议工件残留（dispatch 走 owner
    // import，本无 commit proof 工件）
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_COMMIT_PROOF))).toBe(false);
  });

  it('目标在提交后被外部删除 → typed 冲突留证，不误接受缺席、claim 保留', async () => {
    const src = makeSkillSource('a', 'v1');
    await crashAfterCommit(src);

    fs.rmSync(userSkillDir(), { recursive: true, force: true }); // 证据随目标一起消失
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/identity cannot be proven/);

    expect(fs.existsSync(userSkillDir())).toBe(false);
    expect(fs.existsSync(claimPath())).toBe(true); // claim/intent 现场保留待显式处置
  });

  it('目标被外部替换成无证据目录 → typed 冲突留证，外部字节不覆盖不接受', async () => {
    const src = makeSkillSource('a', 'v1');
    await crashAfterCommit(src);

    fs.rmSync(userSkillDir(), { recursive: true, force: true });
    fs.mkdirSync(userSkillDir(), { recursive: true });
    fs.writeFileSync(path.join(userSkillDir(), 'SKILL.md'), '# external-replacement\n');
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/identity cannot be proven/);

    expect(fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'), 'utf-8')).toBe('# external-replacement\n');
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('证据 installId 不符（占有证据不属于本 intent）→ typed 冲突留证', async () => {
    const src = makeSkillSource('a', 'v1');
    await crashAfterCommit(src);

    const proofAbs = path.join(userSkillDir(), SKILL_COMMIT_PROOF);
    const proof = JSON.parse(fs.readFileSync(proofAbs, 'utf-8'));
    proof.installId = 'someone-else';
    fs.writeFileSync(proofAbs, JSON.stringify(proof, null, 2));
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/identity cannot be proven/);

    expect(fs.existsSync(proofAbs)).toBe(true); // 证据原样保留
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('证据损坏（不可解析）→ typed 冲突留证，不清理 claim', async () => {
    const src = makeSkillSource('a', 'v1');
    await crashAfterCommit(src);

    const proofAbs = path.join(userSkillDir(), SKILL_COMMIT_PROOF);
    fs.writeFileSync(proofAbs, '{corrupted');
    killHolder(claimPath());

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/unreadable/);

    expect(fs.existsSync(proofAbs)).toBe(true);
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('协议工件边界：source 侧残留证据不进 snapshot/payload，claw 目标零污染', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);

    // 模拟 source（dispatch pool live 目录）残留上一次安装的 post-commit 证据——
    // Phase 1919 Step B：claw source 是 committed 投影，live 残留字节构造性不入场
    fs.mkdirSync(dispatchSkillDir(), { recursive: true });
    const staleProof = path.join(dispatchSkillDir(), SKILL_COMMIT_PROOF);
    fs.writeFileSync(staleProof, JSON.stringify({ installId: 'stale', manifestHash: 'stale' }));

    const clawDir = path.join(testDir, '.chestnut', 'claws', 'bob');
    fs.mkdirSync(clawDir, { recursive: true });
    await skillInstallClawCommand(deps, 'bob', 'myskill');

    const clawSkill = path.join(clawDir, 'skills', 'myskill');
    expect(readVersion(clawSkill)).toBe('# myskill v1\n');
    // 证据字节不随快照/staging 落位；claw 自身安装的证据随 published 登记清理
    expect(fs.readdirSync(clawSkill).sort()).toEqual(['SKILL.md', 'run.sh']);
    // source 侧证据原样保留（strip 只作用于快照/staging 副本，不动 source）
    expect(fs.existsSync(staleProof)).toBe(true);
  });
});


describe('source snapshot 生命周期清理（Phase 1916 Step D：HYGIENE-SKILL-SOURCE-SNAPSHOT-ORPHAN）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  function killHolder(claimFile: string): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }
  function skillDirSnapshots(): string[] {
    return fs.readdirSync(claimParentDir()).filter((n) => n.startsWith('.skill-srcsnap-'));
  }

  it('all-published 恢复（崩溃于 claim 释放前）→ 收敛释放 claim，快照零残留', async () => {
    const src = makeSkillSource('a', 'v1');
    // claim 释放失败（此刻快照已正常清理、全目标已 published）
    let crashed = false;
    const crashingFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(claimParentDir())) {
        const origDelete = real.deleteSync.bind(real);
        real.deleteSync = (p: string) => {
          if (!crashed && p.endsWith('.myskill.installing')) {
            crashed = true;
            throw new Error('simulated claim release failure');
          }
          return origDelete(p);
        };
      }
      return real;
    };
    await skillInstallUserCommand({ fsFactory: crashingFactory }, src);

    // claim 残留（intent 全 published），快照已清理
    expect(fs.existsSync(claimPath())).toBe(true);
    const leftover = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    expect(leftover.targets.every((t: { state: string }) => t.state === 'published')).toBe(true);
    expect(skillDirSnapshots()).toEqual([]);
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_COMMIT_PROOF))).toBe(false);

    killHolder(claimPath());
    await skillInstallUserCommand(deps, src);

    // all-published 恢复快速收敛：claim 释放、无快照孤儿
    expect(fs.existsSync(claimPath())).toBe(false);
    expect(skillDirSnapshots()).toEqual([]);
    expect(fs.existsSync(path.join(userSkillDir(), SKILL_COMMIT_PROOF))).toBe(false);
    expect(logSpy.mock.calls.flat().join('\n')).toContain('resumed');
  });

  it('快照清理失败 → warn 可观察留证；下一次同名安装 sweep 收敛孤儿', async () => {
    const src = makeSkillSource('a', 'v1');
    const warnSpy = vi.mocked(console.warn);
    const snapParent = claimParentDir();
    let snapshotRemovals = 0;
    const failingCleanupFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(snapParent)) {
        const origRemoveDir = real.removeDir.bind(real);
        real.removeDir = async (p: string) => {
          if (p.startsWith('.skill-srcsnap-')) {
            snapshotRemovals++;
            // 第一次是复制前对「新快照名」的幂等清理（缺席）；D 语义允许缺席。
            // 第二次才是发布完成后的快照清理失败（可观察告警）。
            if (snapshotRemovals >= 2) throw new Error('simulated snapshot cleanup failure');
          }
          return origRemoveDir(p);
        };
      }
      return real;
    };

    // 发布成功，但快照清理失败 → 孤儿残留 + warn 证据
    await skillInstallUserCommand({ fsFactory: failingCleanupFactory }, src);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(warnSpy.mock.calls.flat().join(' ')).toContain('skill source snapshot');
    expect(skillDirSnapshots()).toHaveLength(1);

    // 下一次同名安装：sweep 收敛孤儿（当前引用受保护、发布后清理）
    await skillInstallUserCommand(deps, src);
    expect(skillDirSnapshots()).toEqual([]);
  });

  it('恢复：当前 intent 引用的快照不被 sweep，同名孤儿被清扫', async () => {
    const src = makeSkillSource('a', 'v1');
    // 崩溃：dispatch 版本发布中途 → claim + 被引用快照残留
    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);
    expect(skillDirSnapshots()).toHaveLength(1); // 被 intent 引用的快照在场

    // 同名孤儿快照（claim 写入前崩溃窗口的残留，无 intent 引用）
    const orphan = path.join(claimParentDir(), '.skill-srcsnap-myskill-orphan00');
    fs.mkdirSync(orphan, { recursive: true });
    fs.writeFileSync(path.join(orphan, 'SKILL.md'), 'orphan');

    killHolder(claimPath());
    await skillInstallUserCommand(deps, src);

    // 孤儿被清扫；引用快照完成恢复并随发布清理
    expect(fs.existsSync(orphan)).toBe(false);
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(skillDirSnapshots()).toEqual([]);
    expect(fs.existsSync(claimPath())).toBe(false);
  });
});


describe('commit proof 清理恢复责任（Phase 2072：HYGIENE-SKILL-COMMIT-PROOF-ALL-PUBLISHED-RECOVERY）', { timeout: WORKFLOW_TEST_TIMEOUT_MS }, () => {
  function killHolder(claimFile = claimPath()): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }

  function proofAbs(targetDir = userSkillDir()): string {
    return path.join(targetDir, SKILL_COMMIT_PROOF);
  }

  function failProofFactory(
    operation: 'read' | 'delete',
    error: Error,
    targetDir = userSkillDir(),
  ): (baseDir: string) => FileSystem {
    let failures = 1;
    const parent = path.dirname(targetDir);
    const rel = `${path.basename(targetDir)}/${SKILL_COMMIT_PROOF}`;
    return (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(parent)) {
        if (operation === 'read') {
          const original = real.readSync.bind(real);
          real.readSync = (p: string) => {
            if (p === rel && failures > 0) {
              failures--;
              throw error;
            }
            return original(p);
          };
        } else {
          const original = real.deleteSync.bind(real);
          real.deleteSync = (p: string) => {
            if (p === rel && failures > 0) {
              failures--;
              throw error;
            }
            return original(p);
          };
        }
      }
      return real;
    };
  }

  function removeLocalSnapshots(): void {
    for (const name of fs.readdirSync(claimParentDir()).filter((n) => n.startsWith('.skill-srcsnap-'))) {
      fs.rmSync(path.join(claimParentDir(), name), { recursive: true, force: true });
    }
  }

  it('fresh 全 published 后 proof 删除失败：保留 claim/proof 与 payload，不发成功回执，cause 可追踪', async () => {
    const src = makeSkillSource('a', 'v1');
    const injected = new Error('simulated proof delete EACCES');
    const audit = { write: vi.fn() };

    expectOwnerCause(await skillInstallUserCommand(
      { fsFactory: failProofFactory('delete', injected) },
      src,
      { audit: audit as never },
    ).then(() => undefined, (error: unknown) => error), injected, 'cleanup_incomplete');

    const pending = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    expect(pending.targets.every((t: { state: string }) => t.state === 'published')).toBe(true);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(fs.readFileSync(path.join(userSkillDir(), 'run.sh'), 'utf-8')).toBe('echo v1\n');
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(fs.existsSync(proofAbs())).toBe(true);
    expect(logSpy).not.toHaveBeenCalled();
    expect(audit.write.mock.calls.filter((c: unknown[]) => c[0] === 'cli_skill_install')).toEqual([]);
  });

  it('all-published 且无 source snapshot：恢复仍清理 proof，不重新发布 dispatch，payload 字节不变', async () => {
    const src = makeSkillSource('a', 'v1');
    await expect(skillInstallUserCommand(
      { fsFactory: failProofFactory('delete', new Error('stop after publish')) }, src,
    )).rejects.toThrow(/cleanup is incomplete/);
    const userBefore = fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'));
    const dispatchBefore = await readDispatchPublished();
    removeLocalSnapshots();
    killHolder();

    let dispatchImports = 0;
    wrapSkillVersions((real) => {
      const original = real.importSkill.bind(real);
      return withVersions(real, {
        importSkill: async (input) => {
          dispatchImports++;
          return original(input);
        },
      });
    });
    await skillInstallUserCommand(deps, src);

    expect(dispatchImports).toBe(0);
    expect(fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'))).toEqual(userBefore);
    expect(await readDispatchPublished()).toBe(dispatchBefore);
    expect(fs.existsSync(proofAbs())).toBe(false);
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('删除失败后的恢复再遇读取失败：两次均保留恢复责任，第三次幂等收敛', async () => {
    const src = makeSkillSource('a', 'v1');
    await expect(skillInstallUserCommand(
      { fsFactory: failProofFactory('delete', new Error('first delete failure')) }, src,
    )).rejects.toThrow(/cleanup is incomplete/);
    killHolder();

    const readFailure = new Error('simulated proof read EIO');
    expectOwnerCause(await skillInstallUserCommand(
      { fsFactory: failProofFactory('read', readFailure) }, src,
    ).then(() => undefined, (error: unknown) => error), readFailure, 'cleanup_incomplete');
    expect(fs.existsSync(claimPath())).toBe(true);
    expect(fs.existsSync(proofAbs())).toBe(true);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');

    killHolder();
    await skillInstallUserCommand(deps, src);
    expect(fs.existsSync(proofAbs())).toBe(false);
    expect(fs.existsSync(claimPath())).toBe(false);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
  });

  it('mixed 中断恢复：先补齐未发布目标，再统一清理；失败时不释放全 published claim', async () => {
    const src = makeSkillSource('a', 'v1');
    await expect(
      installWithDispatchCrash(deps, src),
    ).rejects.toThrow(/simulated crash/);
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(fs.existsSync(proofAbs())).toBe(true);
    killHolder();

    const injected = new Error('mixed recovery proof delete failure');
    expectOwnerCause(await skillInstallUserCommand(
      { fsFactory: failProofFactory('delete', injected) }, src,
    ).then(() => undefined, (error: unknown) => error), injected, 'cleanup_incomplete');

    const pending = JSON.parse(fs.readFileSync(claimPath(), 'utf-8'));
    expect(pending.targets.every((t: { state: string }) => t.state === 'published')).toBe(true);
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(fs.existsSync(proofAbs())).toBe(true);

    killHolder();
    await skillInstallUserCommand(deps, src);
    expect(fs.existsSync(proofAbs())).toBe(false);
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it.each([
    ['installId', 'someone-else'],
    ['manifestHash', 'different-manifest'],
  ])('all-published proof 的 %s 身份冲突：原字节/payload/claim 全保留', async (field, value) => {
    const src = makeSkillSource('a', 'v1');
    await expect(skillInstallUserCommand(
      { fsFactory: failProofFactory('delete', new Error('leave published proof')) }, src,
    )).rejects.toThrow(/cleanup is incomplete/);
    const payloadBefore = fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'));
    const proof = JSON.parse(fs.readFileSync(proofAbs(), 'utf-8'));
    proof[field] = value;
    const altered = JSON.stringify(proof, null, 2);
    fs.writeFileSync(proofAbs(), altered);
    killHolder();

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/cleanup is incomplete/);

    expect(fs.readFileSync(proofAbs(), 'utf-8')).toBe(altered);
    expect(fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'))).toEqual(payloadBefore);
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('all-published proof 非法 JSON：清理失败且证据原字节、payload、claim 均保留', async () => {
    const src = makeSkillSource('a', 'v1');
    await expect(skillInstallUserCommand(
      { fsFactory: failProofFactory('delete', new Error('leave published proof')) }, src,
    )).rejects.toThrow(/cleanup is incomplete/);
    const payloadBefore = fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'));
    fs.writeFileSync(proofAbs(), '{corrupted');
    killHolder();

    await expect(skillInstallUserCommand(deps, src)).rejects.toThrow(/cleanup is incomplete/);

    expect(fs.readFileSync(proofAbs(), 'utf-8')).toBe('{corrupted');
    expect(fs.readFileSync(path.join(userSkillDir(), 'SKILL.md'))).toEqual(payloadBefore);
    expect(fs.existsSync(claimPath())).toBe(true);
  });

  it('dispatch owner 边界：正常安装与 all-published 恢复均不读删 dispatch 目录 proof', async () => {
    const src = makeSkillSource('a', 'v1');
    const dispatchParent = path.dirname(dispatchSkillDir());
    const dispatchProofRel = `myskill/${SKILL_COMMIT_PROOF}`;
    let claimReleaseFailed = false;
    const guardedFactory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(dispatchParent)) {
        const originalRead = real.readSync.bind(real);
        real.readSync = (p: string) => {
          if (p === dispatchProofRel) throw new Error('forbidden dispatch proof read');
          return originalRead(p);
        };
        const originalDelete = real.deleteSync.bind(real);
        real.deleteSync = (p: string) => {
          if (p === dispatchProofRel) throw new Error('forbidden dispatch proof delete');
          return originalDelete(p);
        };
      }
      if (path.resolve(baseDir) === path.resolve(claimParentDir())) {
        const originalDelete = real.deleteSync.bind(real);
        real.deleteSync = (p: string) => {
          if (!claimReleaseFailed && p.endsWith('.myskill.installing')) {
            claimReleaseFailed = true;
            throw new Error('simulated claim release failure');
          }
          return originalDelete(p);
        };
      }
      return real;
    };

    await skillInstallUserCommand({ fsFactory: guardedFactory }, src);
    expect(fs.existsSync(claimPath())).toBe(true);
    killHolder();
    await skillInstallUserCommand({ fsFactory: guardedFactory }, src);

    expect(readVersion(userSkillDir())).toBe('# myskill v1\n');
    expect(await readDispatchPublished()).toBe('# myskill v1\n');
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('claw pinned 全已发布恢复：保留原 sourceVersion，不重导出 live 最新来源', async () => {
    const src = makeSkillSource('a', 'v1');
    await skillInstallUserCommand(deps, src);
    const clawDir = path.join(testDir, '.chestnut', 'claws', 'bob');
    const clawSkill = path.join(clawDir, 'skills', 'myskill');
    const clawClaim = path.join(clawDir, 'skills', '.myskill.installing');
    fs.mkdirSync(clawDir, { recursive: true });

    await expect(skillInstallClawCommand(
      { fsFactory: failProofFactory('delete', new Error('claw proof cleanup failure'), clawSkill) },
      'bob',
      'myskill',
    )).rejects.toThrow(/cleanup is incomplete/);
    const pending = JSON.parse(fs.readFileSync(clawClaim, 'utf-8'));
    const pinnedVersion = pending.sourceVersion as string;
    expect(pending.targets.every((t: { state: string }) => t.state === 'published')).toBe(true);
    expect(readVersion(clawSkill)).toBe('# myskill v1\n');
    expect(fs.existsSync(proofAbs(clawSkill))).toBe(true);

    const srcV2 = makeSkillSource('b', 'v2');
    await skillInstallUserCommand(deps, srcV2);
    expect(await readDispatchPublished()).toBe('# myskill v2\n');
    killHolder(clawClaim);

    let exportSpy: ReturnType<typeof vi.fn> | undefined;
    wrapSkillVersions((real) => {
      exportSpy = vi.fn(real.exportSkillVersion.bind(real));
      return withVersions(real, { exportSkillVersion: exportSpy });
    });
    const audit = { write: vi.fn() };
    await skillInstallClawCommand(deps, 'bob', 'myskill', {
      audit: audit as never,
    });

    expect(exportSpy).toBeDefined();
    expect(exportSpy).not.toHaveBeenCalled();
    expect(readVersion(clawSkill)).toBe('# myskill v1\n');
    expect(fs.readFileSync(path.join(clawSkill, 'run.sh'), 'utf-8')).toBe('echo v1\n');
    expect(fs.existsSync(proofAbs(clawSkill))).toBe(false);
    expect(fs.existsSync(clawClaim)).toBe(false);
    expect(audit.write).toHaveBeenCalledWith(
      'cli_skill_install', 'mode=claw', 'claw=bob', 'skill=myskill', `source_version=${pinnedVersion}`,
    );
  });
});
