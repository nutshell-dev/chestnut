/** Phase 2340 Step D：创建式安装的 CLI 参数、目标选择与输出契约。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { skillInstallClawCommand, skillInstallUserCommand } from '../../src/cli/commands/skill.js';
import { skillListCommand } from '../../src/cli/commands/skill-list.js';
import { CliError } from '../../src/cli/errors.js';
import { createNoFsyncFileSystem } from '../utils/no-fsync-fs.js';
import { captureOwnedProcessRef } from '../../src/foundation/process-exec/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { SkillInstallationError } from '../../src/foundation/skill-system/index.js';
import { createSkillPool, type SkillPool } from '../../src/core/evolution-system/skill-pool.js';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import { makeAudit } from '../helpers/audit.js';
import { userCliEnv } from '../helpers/user-cli-env.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const INSTALL_SCOPE_RUNNER_TIMEOUT_MS = 120_000;
const skillMd = (name: string, desc: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

describe('skill install create-only CLI scope', () => {
  let tmpDir: string;
  let savedRoot: string | undefined;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  const deps = { fsFactory: (baseDir: string): FileSystem => createNoFsyncFileSystem(baseDir) };
  const motionSkills = () => path.join(tmpDir, '.chestnut', 'motion', 'skills');
  const motionSkillDir = () => path.join(motionSkills(), 'myskill');
  const workspaceSkillDir = () => path.join(tmpDir, 'skills', 'myskill');
  const poolDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills');
  const makePool = (): SkillPool => createSkillPool({
    poolDir: poolDir(),
    versionStoreRoot: path.join(tmpDir, '.chestnut', 'motion'),
    rosterPath: path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'evolution', 'dispatch-skills.json'),
    fsFactory: deps.fsFactory,
    audit: makeAudit().audit,
  });

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('skill-install-scope-');
    savedRoot = process.env.CHESTNUT_ROOT;
    process.env.CHESTNUT_ROOT = tmpDir;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(async () => {
    logSpy.mockRestore();
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = savedRoot;
    delete process.env.SKILL_INSTALL_TEST_KEY;
    await cleanupTempDir(tmpDir);
  });

  function makeSkillSource(parent: string, desc: string, version: string): string {
    const src = path.join(tmpDir, parent, 'myskill');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), skillMd('myskill', desc, `# myskill ${version}\n`));
    fs.writeFileSync(path.join(src, 'run.sh'), `echo ${version}\n`);
    return src;
  }

  it('本地安装双目标：Motion list 真可见；workspace 根 skills 与 claws/motion 不再是目标', async () => {
    await skillInstallUserCommand(deps, makeSkillSource('a', 'local origin', 'v1'));
    expect(fs.existsSync(path.join(tmpDir, '.chestnut', 'claws', 'motion'))).toBe(false);
    expect(fs.existsSync(workspaceSkillDir())).toBe(false);
    await skillListCommand(
      { fsFactory: deps.fsFactory, rootConfig: { loadGlobal: () => ({} as never), loadClaw: () => undefined } },
      {},
    );
    expect(stdoutSpy.mock.calls.map(call => String(call[0])).join('')).toContain('myskill: local origin');
    const logs = logSpy.mock.calls.flat().join('\n');
    expect(logs).toContain('.chestnut/motion/skills/myskill');
    expect(logs).toContain('dispatch pool');
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('创建报告已安装/已发布；已存在目标再次安装为 target_exists 且不输出成功日志', async () => {
    await skillInstallUserCommand(deps, makeSkillSource('a', 'origin v1', 'v1'));
    expect(logSpy.mock.calls.map(call => call[0])).toEqual([
      'Installed Motion self skill at .chestnut/motion/skills/myskill',
      'Published dispatch pool version of myskill',
    ]);
    logSpy.mockClear();
    const failure = await skillInstallUserCommand(deps, makeSkillSource('b', 'origin v2', 'v2'))
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).cause).toBeInstanceOf(SkillInstallationError);
    expect(((failure as CliError).cause as SkillInstallationError).kind).toBe('target_exists');
    expect(logSpy).not.toHaveBeenCalled();
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('池发布失败保留已安装的 Motion 副本且不输出成功日志', async () => {
    await makePool().createSkill({
      name: 'myskill',
      sourceDir: makeSkillSource('existing', 'existing', 'v0'),
      note: null,
    });

    const failure = await skillInstallUserCommand(deps, makeSkillSource('new', 'new', 'v1'))
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(CliError);
    expect((failure as Error).message).toContain('was installed, but dispatch pool publication failed');
    expect(fs.readFileSync(path.join(motionSkillDir(), 'SKILL.md'), 'utf8')).toContain('# myskill v1');
    expect(logSpy).not.toHaveBeenCalled();
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('池→Motion 安装（默认目标）：落 Motion 自有 skills，无 claws/motion', async () => {
    await skillInstallUserCommand(deps, makeSkillSource('a', 'origin', 'v1'));
    fs.rmSync(motionSkillDir(), { recursive: true, force: true });
    await skillInstallClawCommand(deps, 'motion', 'myskill');
    expect(fs.existsSync(motionSkillDir())).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.chestnut', 'claws', 'motion'))).toBe(false);
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('真实 CLI：非法参数组合非零拒绝且零安装副作用；合法 --skill 默认 Motion', async () => {
    const cliEntry = path.resolve(process.cwd(), 'dist/cli.js');
    expect(fs.existsSync(cliEntry)).toBe(true);
    const activeDir = path.join(tmpDir, '.chestnut', 'watchdog', 'active');
    fs.mkdirSync(activeDir, { recursive: true });
    const identity = captureOwnedProcessRef(process.pid);
    if (identity.kind !== 'captured') throw new Error('watchdog fixture identity unavailable');
    fs.writeFileSync(path.join(activeDir, 'owner.json'), JSON.stringify({
      schema_version: 2,
      attempt_id: newUuid(),
      owner_token: newUuid(),
      pid: process.pid,
      process_ref: identity.value,
      workspace_root: tmpDir,
      created_at: new Date().toISOString(),
    }));
    const src = makeSkillSource('a', 'origin', 'v1');
    process.env.SKILL_INSTALL_TEST_KEY = 'test';
    fs.writeFileSync(path.join(tmpDir, '.chestnut', 'config.yaml'),
      'version: "1"\nllm:\n  primary:\n    preset: anthropic\n    label: test-primary\n    api_key: ${SKILL_INSTALL_TEST_KEY}\n    model: claude-test\n');
    const runCli = (args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | null }> =>
      new Promise((resolve, reject) => {
        const child = spawn('node', [cliEntry, ...args], { env: userCliEnv(tmpDir), cwd: tmpDir });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', data => { stdout += data.toString(); });
        child.stderr?.on('data', data => { stderr += data.toString(); });
        child.on('error', reject);
        child.on('close', code => resolve({ stdout, stderr, exitCode: code }));
      });
    const mutuallyExclusive = await runCli(['skill', 'install', src, '--skill', 'myskill']);
    expect(mutuallyExclusive.exitCode).not.toBe(0);
    expect(mutuallyExclusive.stderr).toContain('mutually exclusive');
    for (const args of [
      ['skill', 'install', src, '--claw', 'bob'],
      ['skill', 'install', '--claw', 'bob'],
      ['skill', 'install'],
    ]) {
      expect((await runCli(args)).exitCode).not.toBe(0);
    }
    expect(fs.existsSync(motionSkillDir())).toBe(false);
    expect(fs.existsSync(workspaceSkillDir())).toBe(false);
    await expect(makePool().list()).resolves.toEqual([]);

    await skillInstallUserCommand(deps, src);
    fs.rmSync(motionSkillDir(), { recursive: true, force: true });
    const ok = await runCli(['skill', 'install', '--skill', 'myskill']);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain('Motion self skills');
    expect(fs.existsSync(path.join(motionSkillDir(), 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, '.chestnut', 'claws', 'motion'))).toBe(false);
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);
});
