/** Phase 2340 Step D：创建式安装仍只在实例内写入，不触碰实例父目录 skills。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { captureOwnedProcessRef } from '../../src/foundation/process-exec/index.js';
import type { FileSystem } from '../../src/foundation/fs/index.js';
import { createSkillPool, type SkillPool } from '../../src/foundation/skill-system/skill-pool.js';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import { makeAudit } from '../helpers/audit.js';
import { userCliEnv } from '../helpers/user-cli-env.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const INSTANCE_ROOT_RUNNER_TIMEOUT_MS = 120_000;
const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const CLI_ENTRY = path.resolve(process.cwd(), 'dist/cli.js');
const SKILL_MD = (name: string, desc: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

describe.skipIf(!gitAvailable)('skill install create-only instance root', () => {
  let tmpDir: string;
  const deps = { fsFactory: (baseDir: string): FileSystem => new NodeFileSystem({ baseDir }) };
  const parentSkillsDir = () => path.join(tmpDir, 'skills');
  const motionSkillDir = () => path.join(tmpDir, '.chestnut', 'motion', 'skills', 'myskill');
  const poolDir = () => path.join(tmpDir, '.chestnut', 'motion', 'clawspace', 'dispatch-skills');
  const makePool = (): SkillPool => createSkillPool({
    poolDir: poolDir(), fsFactory: deps.fsFactory, audit: makeAudit().audit,
  });

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('skill-install-instance-root-');
    fs.mkdirSync(path.join(tmpDir, '.chestnut', 'watchdog', 'active'), { recursive: true });
    const identity = captureOwnedProcessRef(process.pid);
    if (identity.kind !== 'captured') throw new Error('watchdog fixture identity unavailable');
    fs.writeFileSync(path.join(tmpDir, '.chestnut', 'watchdog', 'active', 'owner.json'), JSON.stringify({
      schema_version: 2,
      attempt_id: newUuid(),
      owner_token: newUuid(),
      pid: process.pid,
      process_ref: identity.value,
      workspace_root: tmpDir,
      created_at: new Date().toISOString(),
    }));
    fs.writeFileSync(path.join(tmpDir, '.chestnut', 'config.yaml'),
      'version: "1"\nllm:\n  primary:\n    preset: anthropic\n    api_key: test\n    model: claude-test\n');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function makeSkillSource(): string {
    const src = path.join(tmpDir, 'source', 'myskill');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), SKILL_MD('myskill', 'local origin', '# myskill v1\n'));
    fs.writeFileSync(path.join(src, 'run.sh'), 'echo v1\n');
    return src;
  }

  function runCli(args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return new Promise((resolve, reject) => {
      const child = spawn('node', [CLI_ENTRY, ...args], { env: userCliEnv(tmpDir), cwd: tmpDir });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', data => { stdout += data.toString(); });
      child.stderr?.on('data', data => { stderr += data.toString(); });
      child.on('error', reject);
      child.on('close', code => resolve({ stdout, stderr, exitCode: code }));
    });
  }

  it('fresh install：父目录零新增写入，Motion/池内容正确', async () => {
    const res = await runCli(['skill', 'install', makeSkillSource()]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(fs.existsSync(parentSkillsDir())).toBe(false);
    expect(fs.readFileSync(path.join(motionSkillDir(), 'SKILL.md'), 'utf8')).toContain('# myskill v1');
    await expect(makePool().loadPublished('myskill')).resolves.toContain('# myskill v1');
  }, INSTANCE_ROOT_RUNNER_TIMEOUT_MS);

  it('父目录已有用户文件：安装后原字节保留、无事务工件混入', async () => {
    fs.mkdirSync(parentSkillsDir(), { recursive: true });
    const userFile = path.join(parentSkillsDir(), 'user-owned.txt');
    const userBytes = 'user owned content — do not touch\n';
    fs.writeFileSync(userFile, userBytes);
    const res = await runCli(['skill', 'install', makeSkillSource()]);
    expect(res.exitCode, res.stderr).toBe(0);
    expect(fs.readFileSync(userFile, 'utf8')).toBe(userBytes);
    expect(fs.readdirSync(parentSkillsDir())).toEqual(['user-owned.txt']);
    expect(fs.existsSync(motionSkillDir())).toBe(true);
  }, INSTANCE_ROOT_RUNNER_TIMEOUT_MS);
});
