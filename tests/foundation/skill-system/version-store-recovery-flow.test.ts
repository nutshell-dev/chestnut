/** Phase 2319 Step H：真实 SkillSystem 发布事实恢复与固定版本安装导出。 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillVersions,
  type SkillBasis,
  type SkillEditHandle,
  type SkillVersions,
  type SkillVersionsOptions,
} from '../../../src/foundation/skill-system/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
const basis: SkillBasis = { actor: 'test-agent', reason: 'publish fact recovery', sourceRefs: ['phase2319-h'] };
const skillMd = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name} desc\n---\n${body}`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

const RECOVERY_FLOW_RUNNER_TIMEOUT_MS = 120_000;

describe.skipIf(!gitAvailable)('SkillSystem 最终发布恢复（Phase 2319 Step H）', { timeout: RECOVERY_FLOW_RUNNER_TIMEOUT_MS }, () => {
  let tmpDir: string;
  beforeEach(async () => { tmpDir = await createTrackedTempDir('skill-publish-facts-'); });
  afterEach(async () => { await cleanupTempDir(tmpDir); });

  const repositoryDir = () => path.join(tmpDir, 'motion', 'clawspace', 'dispatch-skills');
  const workspaceParent = () => path.join(tmpDir, 'motion', 'clawspace', '.dispatch-workspaces');
  const stateDir = () => path.join(tmpDir, 'motion', 'clawspace', '.dispatch-version-state');
  const fsFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

  async function makeService(customFsFactory?: (baseDir: string) => FileSystem): Promise<SkillVersions> {
    const options: SkillVersionsOptions = {
      repositoryDir: repositoryDir(), workspaceParent: workspaceParent(), stateDir: stateDir(),
      routingDir: path.join(path.dirname(stateDir()), '.dispatch-pool-routing'),
      fsFactory: customFsFactory ?? fsFactory, audit: makeAudit().audit,
    };
    return createSkillVersions(options);
  }

  function seed(name: string, body: string): void {
    const dir = path.join(repositoryDir(), name);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(path.join(dir, 'SKILL.md'), skillMd(name, body));
  }

  function writeWorkspace(edit: SkillEditHandle, body: string): void {
    fsSync.writeFileSync(path.join(edit.path, 'SKILL.md'), skillMd('alpha', body));
  }

  function failBusinessReceipt(
    directory: 'edits' | 'imports',
    injected: Error,
    armed: { value: boolean },
  ): (baseDir: string) => FileSystem {
    return baseDir => {
      const backend = new NodeFileSystem({ baseDir });
      return new Proxy(backend, {
        get(target, key) {
          if (key === 'writeAtomic') {
            return async (rel: string, content: string) => {
              const terminal = directory === 'edits' ? '"status": "published"' : '"status": "completed"';
              if (armed.value && baseDir === stateDir() && rel.startsWith(`${directory}/`)
                && content.includes(terminal)) {
                armed.value = false;
                throw injected;
              }
              return target.writeAtomic(rel, content);
            };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
  }

  function advancePadding(count: number): void {
    for (let i = 0; i < count; i++) {
      const head = git(repositoryDir(), 'rev-parse', 'refs/version/published');
      const tree = git(repositoryDir(), 'rev-parse', `${head}^{tree}`);
      const commit = git(repositoryDir(), 'commit-tree', tree, '-p', head, '-m', `padding ${i}`);
      git(repositoryDir(), 'update-ref', 'refs/version/published', commit, head);
    }
  }

  it('createSkillVersions→beginEdit→真实 CAS 后故障→跨 32 条 editStatus→同 version 安装导出', async () => {
    seed('alpha', '# Alpha baseline\n');
    seed('beta', '# Beta baseline\n');
    const armed = { value: true };
    const first = await makeService(failBusinessReceipt(
      'edits', new Error('injected business receipt after real CAS'), armed,
    ));
    const edit = await first.beginEdit({ skillName: 'alpha', requestId: 'req-final-recovery', basis });
    const expectedBytes = skillMd('alpha', '# Alpha recovered bytes\n');
    writeWorkspace(edit, '# Alpha recovered bytes\n');

    // The published update-ref really succeeds; only its business receipt fails.
    await expect(first.submitEdit(edit.editId)).rejects.toThrow('injected business receipt after real CAS');
    expect(armed.value).toBe(false);
    const alphaVersion = git(repositoryDir(), 'rev-parse', 'refs/version/published');
    expect(alphaVersion).toMatch(/^[0-9a-f]{40}$/);
    const editRecordPath = path.join(stateDir(), 'edits', `${edit.editId}.json`);
    const savedRecord = JSON.parse(fsSync.readFileSync(editRecordPath, 'utf8')) as { status: string; version: string | null };
    expect(savedRecord).toMatchObject({ status: 'saved', version: null });

    // Drop every service instance. Publish another skill through the real business flow.
    const second = await makeService();
    const beta = await second.beginEdit({ skillName: 'beta', requestId: 'req-other-skill', basis });
    fsSync.writeFileSync(path.join(beta.path, 'SKILL.md'), skillMd('beta', '# Beta later publication\n'));
    expect((await second.submitEdit(beta.editId)).kind).toBe('published');
    advancePadding(35);
    expect(Number(git(repositoryDir(), 'rev-list', '--count', `${alphaVersion}..refs/version/published`)))
      .toBeGreaterThan(32);
    const beforeRecovery = git(repositoryDir(), 'rev-parse', 'refs/version/published');

    const third = await makeService();
    const recovered = await third.editStatus(edit.editId);
    expect(recovered).toMatchObject({ status: 'published', version: alphaVersion });
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(beforeRecovery);
    expect((await third.editHistory('alpha'))[0]).toMatchObject({
      editId: edit.editId, status: 'published', version: alphaVersion,
    });

    const destination = path.join(tmpDir, 'installed-alpha');
    await third.exportSkillVersion({ name: 'alpha', version: recovered.version as string, destination });
    expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe(expectedBytes);
    expect(recovered.version).toBe(alphaVersion);
  });

  it('prepared import 使用原 publishOperationId 恢复原版本，不重新 begin/save/publish', async () => {
    const source = path.join(tmpDir, 'source', 'gamma');
    fsSync.mkdirSync(source, { recursive: true });
    const bytes = skillMd('gamma', '# Gamma recovered import\n');
    fsSync.writeFileSync(path.join(source, 'SKILL.md'), bytes);
    const armed = { value: true };
    const first = await makeService(failBusinessReceipt(
      'imports', new Error('injected import receipt after real CAS'), armed,
    ));
    const operationId = 'import-final-recovery';
    await expect(first.importSkill({ operationId, name: 'gamma', source, basis })).rejects.toThrow(
      'injected import receipt after real CAS',
    );
    expect(armed.value).toBe(false);
    const version = git(repositoryDir(), 'rev-parse', 'refs/version/published');
    const importsDir = path.join(stateDir(), 'imports');
    const importRecord = JSON.parse(fsSync.readFileSync(
      path.join(importsDir, fsSync.readdirSync(importsDir)[0]), 'utf8',
    )) as { status: string; candidate: string };
    expect(importRecord.status).toBe('prepared');
    const headBefore = git(repositoryDir(), 'rev-parse', 'refs/version/published');

    const second = await makeService();
    const recovered = await second.importSkill({ operationId, name: 'gamma', source, basis });
    expect(recovered).toEqual({ kind: 'published', version });
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(headBefore);
    const destination = path.join(tmpDir, 'installed-gamma');
    await second.exportSkillVersion({ name: 'gamma', version, destination });
    expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe(bytes);
  });
});
