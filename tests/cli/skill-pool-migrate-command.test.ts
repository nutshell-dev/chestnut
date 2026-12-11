/** Phase 2336 Step F-4: real Commander/subprocess coverage on an isolated pool only. */
import { execSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { noopAuditLog } from '../../src/foundation/audit/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import {
  createSkillVersions,
  resolveSkillPoolBinding,
} from '../../src/foundation/skill-system/index.js';
import { runChildProcess, withCleanupPreservingError } from '../utils/child-process.js';
import { skillPoolMigrateCommand } from '../../src/cli/commands/skill-pool-migrate.js';
import { captureCliCallerIdentity, registerMotionCliGuard } from '../../src/cli/motion-cli-guard.js';
import { Command } from 'commander';
import { AGENT_INVOCATION_ENV, CALLER_AGENT_ID_ENV, encodeAgentInvocation } from '../../src/foundation/command-tool/index.js';
import { makeTestAgentAccess } from '../helpers/agent-access.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const CLI_ENTRY = path.resolve(process.cwd(), 'dist/cli.js');
const fsFactory = (baseDir: string): NodeFileSystem => new NodeFileSystem({ baseDir });
/** Vitest protection budgets only; migration and child-process I/O retain their own owner. */
const CLI_MIGRATION_TEST_TIMEOUT_MS = 180_000;
const CLI_MIGRATION_CHILD_TIMEOUT_MS = 90_000;
const content = '---\nname: alpha\ndescription: cli migrated\n---\n# CLI alpha\n';

describe.skipIf(!gitAvailable)('skill pool-migrate CLI', () => {
  it('repeats Motion authorization inside the handler before constructing migration capability', async () => {
    const access = makeTestAgentAccess({ subject: 'alice' });
    vi.stubEnv(CALLER_AGENT_ID_ENV, 'alice');
    vi.stubEnv(AGENT_INVOCATION_ENV, encodeAgentInvocation({ actorId: 'alice', access }));
    registerMotionCliGuard(new Command(), { describeAccess: () => access });
    captureCliCallerIdentity();
    const createMigration = vi.fn();
    try {
      await expect(skillPoolMigrateCommand(
        { fsFactory }, 'prepare', 'denied', { clawspace: '/unused', domainParent: '/unused-domains' },
        { createMigration },
      )).rejects.toThrow('caller-not-allowed');
      expect(createMigration).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      captureCliCallerIdentity();
    }
  });

  it('registers all five verbs and runs prepare/cutover/status/rollback/recutover/enable-writes on the specified isolated pool', async context => {
    const root = await createTrackedTempDir('skill-pool-migrate-cli-');
    await withCleanupPreservingError(async () => {
      const clawspace = path.join(root, 'isolated-clawspace');
      const domainParent = path.join(root, 'authorized-domains');
      const binding = resolveSkillPoolBinding({ clawspaceDir: clawspace, repositoryDirName: 'dispatch-skills' });
      const source = path.join(root, 'source');
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, 'SKILL.md'), content);
      const versions = await createSkillVersions({ ...binding, fsFactory, audit: noopAuditLog });
      expect((await versions.importSkill({
        name: 'alpha', source, operationId: 'cli-f4-seed',
        basis: { actor: 'cli-test', reason: 'seed isolated pool', sourceRefs: [] },
      })).kind).toBe('published');

      const run = async (args: string[]) => {
        const result = await runChildProcess(process.execPath, [CLI_ENTRY, ...args], {
          env: {
            ...process.env,
            CHESTNUT_ROOT: root,
            CHESTNUT_CALLER_AGENT_ID: undefined,
            CHESTNUT_AGENT_INVOCATION: undefined,
            CHESTNUT_SUBAGENT_TASK_ID: undefined,
            NODE_ENV: 'test',
            GIT_CONFIG_NOSYSTEM: '1',
          },
          cwd: root,
          timeoutMs: CLI_MIGRATION_CHILD_TIMEOUT_MS,
          signal: context.signal,
        });
        if (result.error) throw result.error;
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status };
      };

      const help = await run(['skill', 'pool-migrate', '--help']);
      expect(help.exitCode).toBe(0);
      for (const verb of ['prepare', 'cutover', 'enable-writes', 'rollback', 'status']) {
        expect(help.stdout).toContain(verb);
      }
      expect(help.stdout).toContain('enable-writes');
      const enableHelp = await run(['skill', 'pool-migrate', 'enable-writes', '--help']);
      expect(enableHelp.exitCode).toBe(0);
      expect(enableHelp.stdout).toContain('--confirm-no-rollback');

      const prepare = await run([
        'skill', 'pool-migrate', 'prepare', 'cli-f4', '--pool-root', clawspace,
        '--domain-parent', domainParent,
      ]);
      expect(prepare.exitCode, `${prepare.stdout}\n${prepare.stderr}`).toBe(0);
      expect(prepare.stdout).toContain('old processes fail both reads and writes');
      expect(prepare.stdout).toContain('restart old Motion processes on new code');
      expect(prepare.stdout).toContain('real deployment requires separate authorization');
      expect(prepare.stdout).toContain('"state": "verified"');
      expect(prepare.stdout).toContain('"writesEnabled": false');
      expect(fs.lstatSync(binding.repositoryDir).isFile()).toBe(true);
      const prematureEnable = await run([
        'skill', 'pool-migrate', 'enable-writes', 'cli-f4', '--pool-root', clawspace, '--confirm-no-rollback',
      ]);
      expect(prematureEnable.exitCode).toBe(1);
      expect(prematureEnable.stderr).toContain('requires cutover_read');

      // Existing old-entry processes cannot read or write the fenced live paths.
      const fencedRead = await run(['skill', 'pool-migrate', 'status', 'cli-f4', '--pool-root', clawspace]);
      expect(fencedRead.exitCode).toBe(0);
      expect(fencedRead.stdout).toContain('"state": "verified"');

      const cutover = await run(['skill', 'pool-migrate', 'cutover', 'cli-f4', '--pool-root', clawspace]);
      expect(cutover.exitCode).toBe(0);
      expect(cutover.stdout).toContain('"state": "cutover_read"');
      expect(cutover.stdout).toContain('"viewId": "view-');
      expect(cutover.stdout).toContain('"writesEnabled": false');
      const routed = await createSkillVersions({ ...binding, fsFactory, audit: noopAuditLog });
      await expect(routed.loadPublished('alpha')).resolves.toBe(content);
      await expect(routed.beginEdit({
        skillName: 'alpha', requestId: 'cli-no-write',
        basis: { actor: 'cli-test', reason: 'must stay disabled', sourceRefs: [] },
      })).rejects.toThrow('writes remain disabled');

      const status = await run(['skill', 'pool-migrate', 'status', 'cli-f4', '--pool-root', clawspace]);
      expect(status.exitCode).toBe(0);
      expect(status.stdout).toContain('"state": "cutover_read"');
      expect(status.stdout).toContain('"writesEnabled": false');
      const rollback = await run(['skill', 'pool-migrate', 'rollback', 'cli-f4', '--pool-root', clawspace]);
      expect(rollback.exitCode).toBe(0);
      expect(rollback.stdout).toContain('"state": "verified"');
      expect(rollback.stdout).toContain('"writesEnabled": false');
      expect(fs.lstatSync(binding.repositoryDir).isDirectory()).toBe(true);
      const recutover = await run(['skill', 'pool-migrate', 'cutover', 'cli-f4', '--pool-root', clawspace]);
      expect(recutover.exitCode).toBe(0);
      expect(recutover.stdout).toContain('"state": "cutover_read"');
      expect(recutover.stdout).toContain('"rollbackCount": 1');
      expect(recutover.stdout).toContain('"writesEnabled": false');

      const missingConfirmation = await run([
        'skill', 'pool-migrate', 'enable-writes', 'cli-f4', '--pool-root', clawspace,
      ]);
      expect(missingConfirmation.exitCode).toBe(1);
      expect(`${missingConfirmation.stdout}\n${missingConfirmation.stderr}`).toContain('confirm-no-rollback');
      const enabled = await run([
        'skill', 'pool-migrate', 'enable-writes', 'cli-f4', '--pool-root', clawspace, '--confirm-no-rollback',
      ]);
      expect(enabled.exitCode, `${enabled.stdout}\n${enabled.stderr}`).toBe(0);
      expect(enabled.stdout).toContain('"writesEnabled": true');
      expect(enabled.stdout).toContain('first new domain write intent');
      const enabledStatus = await run(['skill', 'pool-migrate', 'status', 'cli-f4', '--pool-root', clawspace]);
      expect(enabledStatus.stdout).toContain('"writesEnabled": true');

      const relative = await run(['skill', 'pool-migrate', 'status', 'cli-f4', '--pool-root', 'relative']);
      expect(relative.exitCode).toBe(1);
      expect(relative.stderr).toContain('normalized absolute path');
      const missingParent = await run(['skill', 'pool-migrate', 'prepare', 'other', '--pool-root', clawspace]);
      expect(missingParent.exitCode).toBe(1);
      expect(missingParent.stderr).toContain('--domain-parent');
    }, () => cleanupTempDir(root));
  }, CLI_MIGRATION_TEST_TIMEOUT_MS);
});
