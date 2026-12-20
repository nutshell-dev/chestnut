/** Phase 2367 Step C: bounded real Commander coverage for create-only skill installation. */
import { describe, expect, it, type TestContext } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { skillInstallUserCommand } from '../../src/cli/commands/skill.js';
import { createSkillPool } from '../../src/core/evolution-system/skill-pool.js';
import { createAuditWriter } from '../../src/foundation/audit/index.js';
import { NodeFileSystem, type FileSystem } from '../../src/foundation/fs/index.js';
import { newUuid } from '../../src/foundation/node-utils/index.js';
import { captureOwnedProcessRef } from '../../src/foundation/process-exec/index.js';
import { userCliEnv } from '../helpers/user-cli-env.js';
import type { ChildProcessResult } from '../utils/child-process.js';
import { withBuiltCliCase } from './fixtures/built-cli-case.js';

const INSTALL_CASE_MS = 120_000;
const INSTALL_COMMAND_MS = 20_000;
// Five sequential commands retain their individual bounds inside the original outer timeout.
const INSTALL_WORK_MS = 5 * INSTALL_COMMAND_MS;
const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });
const skillMd = (name: string, desc: string, body: string): string =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

type RunCli = (args: string[]) => Promise<ChildProcessResult>;

async function checkInstall(tmpDir: string, runCli: RunCli): Promise<void> {
  const cliEntry = path.resolve(process.cwd(), 'dist/cli.js');
  expect(fs.existsSync(cliEntry)).toBe(true);
  const instance = path.join(tmpDir, '.chestnut');
  const activeDir = path.join(instance, 'watchdog', 'active');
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

  const src = path.join(tmpDir, 'a', 'myskill');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'SKILL.md'), skillMd('myskill', 'origin', '# myskill v1\n'));
  fs.writeFileSync(path.join(src, 'run.sh'), 'echo v1\n');
  fs.writeFileSync(path.join(instance, 'config.yaml'),
    'version: "1"\nllm:\n  primary:\n    preset: anthropic\n    label: test-primary\n    api_key: ${SKILL_INSTALL_TEST_KEY}\n    model: claude-test\n');

  const motionSkillDir = () => path.join(instance, 'motion', 'skills', 'myskill');
  const workspaceSkillDir = () => path.join(tmpDir, 'skills', 'myskill');
  const audit = createAuditWriter(fsFactory(instance), 'audit.tsv');
  const pool = createSkillPool({
    poolDir: path.join(instance, 'motion', 'clawspace', 'dispatch-skills'),
    versionStoreRoot: path.join(instance, 'motion'),
    rosterPath: path.join(instance, 'motion', 'clawspace', 'evolution', 'dispatch-skills.json'),
    fsFactory,
    audit,
  });
  const invalid: Array<[string[], string]> = [
    [[src, '--skill', 'myskill'], 'mutually exclusive'],
    [[src, '--claw', 'bob'], '--claw only selects the target'],
    [['--claw', 'bob'], '--skill <name> is required with --claw'],
    [[], 'source path is required'],
  ];
  for (const [args, reason] of invalid) {
    const result = await runCli(['skill', 'install', ...args]);
    expect(result.status).not.toBeNull();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(reason);
  }
  expect(fs.existsSync(motionSkillDir())).toBe(false);
  expect(fs.existsSync(workspaceSkillDir())).toBe(false);
  await expect(pool.list()).resolves.toEqual([]);

  const oldRoot = process.env.CHESTNUT_ROOT;
  const oldTestKey = process.env.SKILL_INSTALL_TEST_KEY;
  try {
    process.env.CHESTNUT_ROOT = tmpDir;
    process.env.SKILL_INSTALL_TEST_KEY = 'test';
    await skillInstallUserCommand({ fsFactory }, src, { audit });
  } finally {
    if (oldRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = oldRoot;
    if (oldTestKey === undefined) delete process.env.SKILL_INSTALL_TEST_KEY;
    else process.env.SKILL_INSTALL_TEST_KEY = oldTestKey;
  }
  fs.rmSync(motionSkillDir(), { recursive: true, force: true });
  const ok = await runCli(['skill', 'install', '--skill', 'myskill']);
  expect(ok.status, ok.stderr).toBe(0);
  expect(ok.stdout).toContain('Motion self skills');
  expect(fs.existsSync(path.join(motionSkillDir(), 'SKILL.md'))).toBe(true);
  expect(fs.existsSync(path.join(instance, 'claws', 'motion'))).toBe(false);
}

const runInstall = (context: TestContext) => withBuiltCliCase(context, {
  prefix: 'skill-install-scope-',
  commandMs: INSTALL_COMMAND_MS,
  workMs: INSTALL_WORK_MS,
}, async (tmpDir, run) => {
  const env = userCliEnv(tmpDir, { ...process.env, SKILL_INSTALL_TEST_KEY: 'test' });
  const runCli = (args: string[]) => run({ args, cwd: tmpDir, env });
  await checkInstall(tmpDir, runCli);
});

describe('skill install create-only CLI scope', () => {
  it('真实 CLI：非法参数组合非零拒绝且零安装副作用；合法 --skill 默认 Motion', runInstall, INSTALL_CASE_MS);
});
