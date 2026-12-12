/** Phase 2340 Step D：创建式安装的 CLI 参数、目标选择与输出契约。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { skillInstallClawCommand, skillInstallUserCommand } from '../../src/cli/commands/skill.js';
import { skillListCommand } from '../../src/cli/commands/skill-list.js';
import { CliError } from '../../src/cli/errors.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { captureOwnedProcessRef } from '../../src/foundation/process-exec/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { SkillInstallationError } from '../../src/foundation/skill-system/index.js';
import { createSkillPool, type SkillPool } from '../../src/foundation/skill-system/skill-pool.js';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import { makeAudit } from '../helpers/audit.js';
import { userCliEnv } from '../helpers/user-cli-env.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const INSTALL_SCOPE_RUNNER_TIMEOUT_MS = 120_000;
const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const skillMd = (name: string, desc: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

describe.skipIf(!gitAvailable)('skill install create-only CLI scope', () => {
  let tmpDir: string;
  let savedRoot: string | undefined;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let stdoutSpy: ReturnType<typeof vi.spyOn>;

  const deps = { fsFactory: (baseDir: string): FileSystem => new NodeFileSystem({ baseDir }) };
  const motionSkills = () => path.join(tmpDir, '.chestnut', 'motion', 'skills');
  const motionSkillDir = () => path.join(motionSkills(), 'myskill');
  const workspaceSkillDir = () => path.join(tmpDir, 'skills', 'myskill');
  const poolDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills');
  const makePool = (): SkillPool => createSkillPool({
    poolDir: poolDir(), fsFactory: deps.fsFactory, audit: makeAudit().audit,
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

  it('本地安装双目标：Motion list 真可见 + 池版本在；workspace 根 skills 不再是目标', async () => {
    await skillInstallUserCommand(deps, makeSkillSource('a', 'local origin', 'v1'));
    expect(fs.readFileSync(path.join(motionSkillDir(), 'SKILL.md'), 'utf8')).toContain('# myskill v1');
    expect(fs.existsSync(path.join(tmpDir, '.chestnut', 'claws', 'motion'))).toBe(false);
    expect(fs.existsSync(workspaceSkillDir())).toBe(false);
    await skillListCommand(
      { fsFactory: deps.fsFactory, rootConfig: { loadGlobal: () => ({} as never), loadClaw: () => undefined } },
      {},
    );
    expect(stdoutSpy.mock.calls.map(call => String(call[0])).join('')).toContain('myskill: local origin');
    await expect(makePool().loadPublished('myskill')).resolves.toContain('# myskill v1');
    const logs = logSpy.mock.calls.flat().join('\n');
    expect(logs).toContain('.chestnut/motion/skills/myskill');
    expect(logs).toContain('dispatch pool');
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('创建报告已安装/已发布；已存在目标再次安装为 target_exists 且内容不变', async () => {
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
    expect(fs.readFileSync(path.join(motionSkillDir(), 'SKILL.md'), 'utf8')).toContain('# myskill v1');
    await expect(makePool().loadPublished('myskill')).resolves.toContain('# myskill v1');
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('同名隔离：安装后编辑 Motion 自有副本不改池版本；池→claw 取池固定版本', async () => {
    await skillInstallUserCommand(deps, makeSkillSource('a', 'origin', 'v1'));
    fs.writeFileSync(path.join(motionSkillDir(), 'SKILL.md'),
      skillMd('myskill', 'motion edited', '# myskill USER-EDITED\n'));
    await expect(makePool().loadPublished('myskill')).resolves.toContain('# myskill v1');
    fs.mkdirSync(path.join(tmpDir, '.chestnut', 'claws', 'bob'), { recursive: true });
    await skillInstallClawCommand(deps, 'bob', 'myskill');
    expect(fs.readFileSync(path.join(tmpDir, '.chestnut', 'claws', 'bob', 'skills', 'myskill', 'SKILL.md'), 'utf8'))
      .toContain('# myskill v1');
    expect(fs.readFileSync(path.join(motionSkillDir(), 'SKILL.md'), 'utf8')).toContain('USER-EDITED');
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('池→Motion 安装（默认目标）：落 Motion 自有 skills，无 claws/motion', async () => {
    await skillInstallUserCommand(deps, makeSkillSource('a', 'origin', 'v1'));
    fs.rmSync(motionSkillDir(), { recursive: true, force: true });
    await skillInstallClawCommand(deps, 'motion', 'myskill');
    expect(fs.readFileSync(path.join(motionSkillDir(), 'SKILL.md'), 'utf8')).toContain('# myskill v1');
    expect(fs.existsSync(path.join(tmpDir, '.chestnut', 'claws', 'motion'))).toBe(false);
    expect(fs.readdirSync(motionSkills()).filter(name => name.startsWith('.'))).toEqual([]);
  }, INSTALL_SCOPE_RUNNER_TIMEOUT_MS);

  it('两个安装入口争同一 Motion 目标：只创建不覆盖，最终仍为单一完整版本', async () => {
    await skillInstallUserCommand(deps, makeSkillSource('a', 'origin', 'v1'));
    fs.rmSync(motionSkillDir(), { recursive: true, force: true });
    const results = await Promise.allSettled([
      skillInstallUserCommand(deps, makeSkillSource('b', 'local contender', 'vL')),
      skillInstallClawCommand(deps, 'motion', 'myskill'),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find(result => result.status === 'rejected');
    expect(rejected?.status).toBe('rejected');
    if (rejected?.status === 'rejected') {
      expect(rejected.reason).toBeInstanceOf(CliError);
      expect(((rejected.reason as CliError).cause as SkillInstallationError).kind).toBe('target_exists');
    }
    expect(fs.readFileSync(path.join(motionSkillDir(), 'SKILL.md'), 'utf8')).toContain('# myskill v1');
    expect(fs.readFileSync(path.join(motionSkillDir(), 'run.sh'), 'utf8')).toBe('echo v1\n');
    await expect(makePool().loadPublished('myskill')).resolves.toContain('# myskill v1');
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
    for (const args of [
      ['skill', 'install', src, '--skill', 'myskill'],
      ['skill', 'install', src, '--claw', 'bob'],
      ['skill', 'install', '--claw', 'bob'],
      ['skill', 'install'],
    ]) {
      expect((await runCli(args)).exitCode).not.toBe(0);
    }
    expect((await runCli(['skill', 'install', src, '--skill', 'myskill'])).stderr).toContain('mutually exclusive');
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
