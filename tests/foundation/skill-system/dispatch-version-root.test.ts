/**
 * Phase 1919 Step B：dispatch 独立版本根与入口切换（SkillVersions）契约测试。
 *
 * 真实 Git 验证：
 * - 旧 live 树一次性迁移为版本库 baseline（备份 + 迁移记录 + 内容校验；
 *   嵌套 agent repo 内仍建独立根）；重复启动不重建 baseline、不丢历史
 * - 旧活动 intent/marker/staging 在场 → 迁移阻断 loud 失败，不绕过
 * - 全部读取走固定版本物化投影：dirty live 不漏入；.git 不当 payload
 * - import 分支保存 + 条件发布：新版本发布、幂等重放、晚发布者冲突候选保留
 * - Phase 2319 Step E：中立库观察状态表、首次迁移状态回执停止与原 ID/备份恢复
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import {
  createSkillVersions,
  SkillVersionError,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import * as versionStoreModule from '../../../src/foundation/version-store/index.js';
import { createVersionStore } from '../../../src/foundation/version-store/index.js';
import { exec as realExec } from '../../../src/foundation/process-exec/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { interceptVersionStoreExec } from '../../helpers/version-store-exec.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

vi.mock('../../../src/foundation/version-store/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/foundation/version-store/index.js')>()),
}));

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

const SKILL_MD = (name: string, desc: string, body: string) => `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

function treeFact(root: string): string {
  if (!fsSync.existsSync(root)) return '<absent>';
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else {
      lines.push(`f:${rel}:${stat.mtimeMs}:${createHash('sha256').update(fsSync.readFileSync(abs)).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
}

describe.skipIf(!gitAvailable)('dispatch 独立版本根与入口切换（phase 1919 Step B）', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('skill-versions-b-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  const repositoryDir = () => path.join(tmpDir, 'motion', 'clawspace', 'dispatch-skills');
  const workspaceParent = () => path.join(tmpDir, 'motion', 'clawspace', '.dispatch-workspaces');
  const stateDir = () => path.join(tmpDir, 'motion', 'clawspace', '.dispatch-version-state');

  function fsFactory(baseDir: string): NodeFileSystem {
    return new NodeFileSystem({ baseDir });
  }

  async function makeService(opts?: {
    exec?: typeof realExec;
    fsFactory?: (baseDir: string) => FileSystem;
  }): Promise<SkillVersions> {
    if (opts?.exec !== undefined) interceptVersionStoreExec(repositoryDir(), opts.exec);
    return createSkillVersions({
      repositoryDir: repositoryDir(),
      workspaceParent: workspaceParent(),
      stateDir: stateDir(),
      routingDir: path.join(path.dirname(stateDir()), '.dispatch-pool-routing'),
      fsFactory: opts?.fsFactory ?? fsFactory,
      audit: makeAudit().audit,
    });
  }

  function seedLiveSkill(name: string, body: string): void {
    const dir = path.join(repositoryDir(), name);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(path.join(dir, 'SKILL.md'), SKILL_MD(name, `${name} desc`, body));
  }

  function writeSource(name: string, body: string): string {
    const dir = path.join(tmpDir, 'sources', name);
    fsSync.mkdirSync(dir, { recursive: true });
    fsSync.writeFileSync(path.join(dir, 'SKILL.md'), SKILL_MD(name, `${name} desc`, body));
    return dir;
  }

  function readImportCandidate(operationId: string): string | undefined {
    const dir = path.join(stateDir(), 'imports');
    for (const file of fsSync.readdirSync(dir)) {
      const record = JSON.parse(fsSync.readFileSync(path.join(dir, file), 'utf8')) as {
        operationId: string;
        candidate: string;
      };
      if (record.operationId === operationId) return record.candidate;
    }
    return undefined;
  }

  const basis = { actor: 'test', reason: 'unit test import', sourceRefs: ['test://fixture'] };

  it('空目录 baseline：版本库建立、无技能、重复启动不重建', async () => {
    expect(fsSync.existsSync(repositoryDir())).toBe(false);
    const svc = await makeService();
    expect(await svc.formatPublishedForContext()).toContain('No skills loaded');
    await expect(svc.readPublished('nope')).rejects.toMatchObject({ kind: 'not_found' });
    const published = git(repositoryDir(), 'rev-parse', 'refs/version/published');

    const svc2 = await makeService();
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(published);
    await expect(svc2.readPublished('nope')).rejects.toMatchObject({ kind: 'not_found' });
  });

  it('旧 live 树一次性迁移：内容不变、备份在场、迁移记录持久化、repo 根字节不动', async () => {
    seedLiveSkill('alpha', '# Alpha v1\n');
    seedLiveSkill('beta', '# Beta v1\n');

    const svc = await makeService();
    const a = await svc.readPublished('alpha');
    expect((await svc.skillHistory('alpha')).find(entry => entry.status === 'published')?.version)
      .toBe(a.sourceVersion);
    expect(await svc.loadPublished('alpha')).toContain('# Alpha v1');
    const formatted = await svc.formatPublishedForContext();
    expect(formatted).toContain('alpha');
    expect(formatted).toContain('beta');

    // 迁移记录 + 内容校验 + 备份
    const state = JSON.parse(fsSync.readFileSync(path.join(stateDir(), 'state.json'), 'utf8')) as {
      migration: { phase: string; migrationId: string; contentSha256: string | null; skills: string[] };
      skills: string[];
    };
    expect(state.migration.phase).toBe('ready');
    expect(state.migration.skills).toEqual(['alpha', 'beta']);
    expect(state.migration.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    const backups = fsSync.readdirSync(stateDir()).filter(n => n.startsWith('migration-backup-'));
    expect(backups).toHaveLength(1);
    expect(fsSync.readFileSync(path.join(stateDir(), backups[0], 'alpha', 'SKILL.md'), 'utf8')).toContain('# Alpha v1');
    // repo 根旧字节原样保留（不删历史/字节）
    expect(fsSync.readFileSync(path.join(repositoryDir(), 'alpha', 'SKILL.md'), 'utf8')).toContain('# Alpha v1');
    // Phase 1921 Step D：读取结果只含不可变身份（不再有共享投影路径句柄）；
    // 物化经 exportSkillVersion 到调用方独占目录，且绝不落在库内
    expect('materializedPath' in a).toBe(false);
    const exportDir = path.join(tmpDir, 'export-alpha');
    await svc.exportSkillVersion({ name: 'alpha', version: a.sourceVersion, destination: exportDir });
    expect(fsSync.readFileSync(path.join(exportDir, 'SKILL.md'), 'utf8')).toContain('# Alpha v1');
    expect(exportDir.startsWith(repositoryDir())).toBe(false);
  });

  it('嵌套 agent repo 内仍建独立 Git 根', async () => {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    git(tmpDir, 'init');
    seedLiveSkill('alpha', '# Alpha\n');
    await makeService();
    expect(git(repositoryDir(), 'rev-parse', '--path-format=absolute', '--show-toplevel'))
      .toBe(fsSync.realpathSync(repositoryDir()));
  });

  it('旧活动 marker/staging 在场 → migration_blocked 留证，不绕过', async () => {
    seedLiveSkill('alpha', '# Alpha\n');
    fsSync.writeFileSync(path.join(repositoryDir(), 'alpha', '.skill-publishing'), 'busy');
    const err = await makeService().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkillVersionError);
    expect((err as SkillVersionError).kind).toBe('migration_blocked');
    expect((err as SkillVersionError).evidence.some(p => p.includes('.skill-publishing'))).toBe(true);
    // 不绕过：库未建立
    expect(fsSync.existsSync(path.join(repositoryDir(), '.git'))).toBe(false);
  });

  it('旧 staging/trash/srcsnap 隐藏目录在场 → migration_blocked', async () => {
    seedLiveSkill('alpha', '# Alpha\n');
    fsSync.mkdirSync(path.join(repositoryDir(), '.skill-staging-xyz'), { recursive: true });
    const err = await makeService().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkillVersionError);
    expect((err as SkillVersionError).kind).toBe('migration_blocked');
    expect(fsSync.existsSync(path.join(repositoryDir(), '.git'))).toBe(false);
  });

  it('已有版本库但无迁移状态 → baseline_failed，不覆盖', async () => {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    // 非本服务创建的版本库
    await createVersionStore({
      repositoryDir: repositoryDir(),
      workspaceParent: workspaceParent(),
      fs: fsFactory(repositoryDir()),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    });
    const err = await makeService().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SkillVersionError);
    expect((err as SkillVersionError).kind).toBe('baseline_failed');
  });

  for (const migration of ['ready', 'null'] as const) {
    it(`状态表：${migration} state + absent 库 → baseline_failed，且不创建空库`, async () => {
      await makeService();
      const statePath = path.join(stateDir(), 'state.json');
      const original = JSON.parse(fsSync.readFileSync(statePath, 'utf8')) as { migration: unknown };
      if (migration === 'null') {
        original.migration = null;
        fsSync.writeFileSync(statePath, JSON.stringify(original, null, 2));
      }
      const before = fsSync.readFileSync(statePath, 'utf8');
      fsSync.rmSync(repositoryDir(), { recursive: true });

      const error = await makeService().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SkillVersionError);
      expect((error as SkillVersionError).kind).toBe('baseline_failed');
      expect(fsSync.existsSync(repositoryDir())).toBe(false);
      expect(fsSync.readFileSync(statePath, 'utf8')).toBe(before);
    });
  }

  it('状态表：无 state + incomplete 库 → baseline_failed，初始化现场原样保留', async () => {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    const descriptorPath = path.join(repositoryDir(), '.version-store-repository.json');
    const lockPath = path.join(repositoryDir(), '.version-store-init.lock');
    const descriptor = JSON.stringify({
      schema: 1, repositoryId: 'interrupted-id', backend: 'git', state: 'initializing', storageFormat: 1,
    });
    fsSync.writeFileSync(descriptorPath, descriptor);
    fsSync.writeFileSync(lockPath, 'residual-lock');

    const error = await makeService().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect(error).toMatchObject({
      kind: 'baseline_failed',
      evidence: expect.arrayContaining(['initializing-repository-descriptor', 'initialization-lock-present']),
    });
    expect(fsSync.readFileSync(descriptorPath, 'utf8')).toBe(descriptor);
    expect(fsSync.readFileSync(lockPath, 'utf8')).toBe('residual-lock');
    expect(fsSync.existsSync(path.join(repositoryDir(), '.git'))).toBe(false);
    expect(fsSync.existsSync(path.join(stateDir(), 'state.json'))).toBe(false);
  });

  it('状态表：无 state + incompatible 库 → baseline_failed，cause/evidence 与外来库字节保留', async () => {
    fsSync.mkdirSync(repositoryDir(), { recursive: true });
    git(repositoryDir(), 'init');
    fsSync.writeFileSync(path.join(repositoryDir(), 'ordinary.txt'), 'foreign payload\n');
    const configBefore = fsSync.readFileSync(path.join(repositoryDir(), '.git', 'config'), 'utf8');

    const error = await makeService().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect(error).toMatchObject({
      kind: 'baseline_failed',
      cause: expect.any(Error),
      evidence: expect.arrayContaining(['foreign-git-repository']),
    });
    expect(fsSync.readFileSync(path.join(repositoryDir(), '.git', 'config'), 'utf8')).toBe(configBefore);
    expect(fsSync.readFileSync(path.join(repositoryDir(), 'ordinary.txt'), 'utf8')).toBe('foreign payload\n');
    expect(fsSync.existsSync(path.join(repositoryDir(), '.version-store-repository.json'))).toBe(false);
    expect(fsSync.existsSync(path.join(stateDir(), 'state.json'))).toBe(false);
  });

  it('观察抛错不得折叠成 absent：保留原 cause/evidence，零版本写入', async () => {
    const injected = Object.assign(new Error('injected repository observation EIO'), { code: 'EIO' });
    const failingFsFactory = (baseDir: string): FileSystem => {
      const backend = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) !== path.resolve(repositoryDir())) return backend;
      return new Proxy(backend, {
        get(target, property) {
          if (property === 'stat') {
            return async (rel: string) => {
              if (rel === '.git') throw injected;
              return target.stat(rel);
            };
          }
          const value = Reflect.get(target, property);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };

    const error = await makeService({ fsFactory: failingFsFactory }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect(error).toMatchObject({
      kind: 'store_error',
      cause: { kind: 'observation_failed', cause: injected },
      evidence: expect.arrayContaining(['path=.git']),
    });
    expect(fsSync.existsSync(repositoryDir())).toBe(false);
    expect(fsSync.existsSync(path.join(stateDir(), 'state.json'))).toBe(false);
  });

  it('状态表：ready state + 可恢复 incomplete 库 → existing 接纳，不重跑 baseline', async () => {
    seedLiveSkill('alpha', '# Alpha existing\n');
    const svc1 = await makeService();
    const published = git(repositoryDir(), 'rev-parse', 'refs/version/published');
    const statePath = path.join(stateDir(), 'state.json');
    const stateBefore = fsSync.readFileSync(statePath, 'utf8');
    fsSync.rmSync(path.join(repositoryDir(), '.version-store-repository.json'));

    const svc2 = await makeService();
    expect(await svc2.loadPublished('alpha')).toContain('# Alpha existing');
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(published);
    expect(fsSync.readFileSync(statePath, 'utf8')).toBe(stateBefore);
    expect(fsSync.readdirSync(stateDir()).filter(name => name.startsWith('migration-backup-'))).toHaveLength(1);
    await expect(svc1.readPublished('alpha')).resolves.toEqual(await svc2.readPublished('alpha'));
  });

  it('existing 打开 ready 缺后端：store_error，state/投影与备份引用零写且不建空库', async () => {
    const svc = await makeService();
    const imported = await svc.importSkill({
      name: 'alpha', source: writeSource('alpha', '# Alpha imported\n'),
      operationId: 'import-alpha-before-backend-loss', basis,
    });
    expect(imported.kind).toBe('published');
    const published = git(repositoryDir(), 'rev-parse', 'refs/version/published');
    const stateBefore = treeFact(stateDir());
    const backup = path.join(tmpDir, 'ready-backend-backup');
    fsSync.renameSync(path.join(repositoryDir(), '.git'), backup);
    const repositoryBefore = treeFact(repositoryDir());
    const backupBefore = treeFact(backup);

    const error = await makeService().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SkillVersionError);
    expect(error).toMatchObject({
      kind: 'store_error',
      cause: { kind: 'repository_incompatible' },
    });
    expect(treeFact(stateDir())).toBe(stateBefore);
    expect(treeFact(repositoryDir())).toBe(repositoryBefore);
    expect(treeFact(backup)).toBe(backupBefore);
    expect(fsSync.existsSync(path.join(repositoryDir(), '.git'))).toBe(false);
    expect(execFileSync('git', ['--git-dir', backup, 'rev-parse', 'refs/version/published'], {
      env: GIT_ENV, encoding: 'utf8',
    }).trim()).toBe(published);
  });

  it('状态表：migration=null + ready 库 → existing，不重跑业务 baseline', async () => {
    seedLiveSkill('alpha', '# Alpha null migration\n');
    await makeService();
    const published = git(repositoryDir(), 'rev-parse', 'refs/version/published');
    const statePath = path.join(stateDir(), 'state.json');
    const state = JSON.parse(fsSync.readFileSync(statePath, 'utf8')) as { migration: unknown };
    state.migration = null;
    fsSync.writeFileSync(statePath, JSON.stringify(state, null, 2));
    const before = fsSync.readFileSync(statePath, 'utf8');

    const svc = await makeService();
    expect(await svc.loadPublished('alpha')).toContain('# Alpha null migration');
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(published);
    expect(fsSync.readFileSync(statePath, 'utf8')).toBe(before);
  });

  for (const observation of ['ready', 'incomplete'] as const) {
    it(`状态表：migrating state + ${observation} 库 → existing 后续作同一 migrationId`, async () => {
      seedLiveSkill('alpha', `# Alpha resumed ${observation}\n`);
      await createVersionStore({
        repositoryDir: repositoryDir(),
        workspaceParent: workspaceParent(),
        fs: fsFactory(repositoryDir()),
        audit: makeAudit().audit,
        openMode: 'create-if-absent',
      });
      const migrationId = `interrupted-${observation}`;
      fsSync.mkdirSync(stateDir(), { recursive: true });
      fsSync.writeFileSync(path.join(stateDir(), 'state.json'), JSON.stringify({
        schema: 1,
        migration: {
          schema: 1, phase: 'migrating', migrationId, contentSha256: null,
          at: '2026-01-02T03:04:05.000Z', skills: ['alpha'],
        },
        skills: ['alpha'],
      }, null, 2));
      if (observation === 'incomplete') {
        fsSync.rmSync(path.join(repositoryDir(), '.version-store-repository.json'));
      }

      const svc = await makeService();
      expect(await svc.loadPublished('alpha')).toContain(`# Alpha resumed ${observation}`);
      expect(JSON.parse(fsSync.readFileSync(path.join(stateDir(), 'state.json'), 'utf8'))).toMatchObject({
        migration: { phase: 'ready', migrationId },
      });
    });
  }

  for (const receiptKind of ['committed_platform_limited', 'committed_durability_unknown'] as const) {
    it(`首次 migration state 回执 ${receiptKind}：当轮停在建库前，下轮确认原文件并续用原 ID/备份`, async () => {
      seedLiveSkill('alpha', '# Alpha durable recovery\n');
      const createSpy = vi.spyOn(versionStoreModule, 'createVersionStore');
      const receiptError = Object.assign(new Error(`injected ${receiptKind}`), { code: 'EIO' });
      const syncs: string[] = [];
      let inject = true;
      const failingFsFactory = (baseDir: string): FileSystem => {
        const backend = new NodeFileSystem({ baseDir });
        if (path.resolve(baseDir) !== path.resolve(stateDir())) return backend;
        return new Proxy(backend, {
          get(target, property) {
            if (property === 'writeAtomic') {
              return async (rel: string, content: string): Promise<AtomicWriteResult> => {
                const result = await target.writeAtomic(rel, content);
                if (inject && rel === 'state.json' && content.includes('"phase": "migrating"')) {
                  inject = false;
                  return { kind: receiptKind, error: receiptError };
                }
                return result;
              };
            }
            if (property === 'syncSync') {
              return (rel: string): void => {
                syncs.push(rel);
                target.syncSync(rel);
              };
            }
            const value = Reflect.get(target, property);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };

      const first = await makeService({ fsFactory: failingFsFactory }).catch((e: unknown) => e);
      expect(first).toBeInstanceOf(SkillVersionError);
      expect(first).toMatchObject({ kind: 'store_error', cause: receiptError });
      expect(createSpy).not.toHaveBeenCalled();
      expect(fsSync.existsSync(path.join(repositoryDir(), '.git'))).toBe(false);
      const statePath = path.join(stateDir(), 'state.json');
      const initial = JSON.parse(fsSync.readFileSync(statePath, 'utf8')) as {
        migration: { migrationId: string; phase: string };
      };
      expect(initial.migration.phase).toBe('migrating');
      const backupName = fsSync.readdirSync(stateDir()).find(name => name.startsWith('migration-backup-'));
      expect(backupName).toBeDefined();
      const backupPath = path.join(stateDir(), backupName as string, 'alpha', 'SKILL.md');
      const backupBefore = fsSync.readFileSync(backupPath, 'utf8');

      const svc = await makeService({ fsFactory: failingFsFactory });
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(syncs.slice(0, 2)).toEqual(['state.json', '.']);
      const recovered = JSON.parse(fsSync.readFileSync(statePath, 'utf8')) as {
        migration: { migrationId: string; phase: string };
      };
      expect(recovered.migration).toMatchObject({ migrationId: initial.migration.migrationId, phase: 'ready' });
      expect(fsSync.readdirSync(stateDir()).filter(name => name.startsWith('migration-backup-'))).toEqual([backupName]);
      expect(fsSync.readFileSync(backupPath, 'utf8')).toBe(backupBefore);
      expect(await svc.loadPublished('alpha')).toContain('# Alpha durable recovery');
    });
  }

  it('importSkill：新技能发布、幂等重放同版本、更新产生新版本、重启后历史不丢', async () => {
    const svc = await makeService();
    const srcV1 = writeSource('gamma', '# Gamma v1\n');
    const r1 = await svc.importSkill({ name: 'gamma', source: srcV1, operationId: 'imp-g1', basis });
    expect(r1.kind).toBe('published');

    // 幂等重放：同 operationId 同输入 → 相同版本
    const replay = await svc.importSkill({ name: 'gamma', source: srcV1, operationId: 'imp-g1', basis });
    expect(replay).toEqual(r1);

    // 更新：新 operationId → 新版本；readPublished 随之推进
    const v1 = (await svc.readPublished('gamma')).sourceVersion;
    const srcV2 = writeSource('gamma', '# Gamma v2\n');
    const r2 = await svc.importSkill({ name: 'gamma', source: srcV2, operationId: 'imp-g2', basis });
    expect(r2.kind).toBe('published');
    const v2 = (await svc.readPublished('gamma')).sourceVersion;
    expect(v2).not.toBe(v1);
    expect(await svc.loadPublished('gamma')).toContain('# Gamma v2');
    expect(await svc.formatPublishedForContext()).toContain('gamma');

    // 重启（新实例）：版本与历史保持
    const published = git(repositoryDir(), 'rev-parse', 'refs/version/published');
    const svc2 = await makeService();
    expect(git(repositoryDir(), 'rev-parse', 'refs/version/published')).toBe(published);
    expect((await svc2.readPublished('gamma')).sourceVersion).toBe(v2);
    expect(await svc2.loadPublished('gamma')).toContain('# Gamma v2');
  });

  it('反向：dirty live 工作区字节绝不漏入固定版本读取', async () => {
    seedLiveSkill('alpha', '# Alpha committed\n');
    const svc = await makeService();
    // 库根工作区被直接改写（旧习惯/意外），没有经版本服务发布
    fsSync.writeFileSync(path.join(repositoryDir(), 'alpha', 'SKILL.md'), SKILL_MD('alpha', 'alpha desc', '# Alpha DIRTY\n'));
    fsSync.writeFileSync(path.join(repositoryDir(), 'alpha', 'stray.txt'), 'dirty\n');

    const a = await svc.readPublished('alpha');
    const exportDir = path.join(tmpDir, 'export-dirty-check');
    await svc.exportSkillVersion({ name: 'alpha', version: a.sourceVersion, destination: exportDir });
    const content = fsSync.readFileSync(path.join(exportDir, 'SKILL.md'), 'utf8');
    expect(content).toContain('# Alpha committed');
    expect(content).not.toContain('DIRTY');
    expect(fsSync.existsSync(path.join(exportDir, 'stray.txt'))).toBe(false);
    expect(await svc.loadPublished('alpha')).toContain('# Alpha committed');
  });

  it('反向：.git 不当 payload——source 含 .git 拒绝；投影/摘要不出现 .git', async () => {
    seedLiveSkill('epsilon', '# Epsilon\n');
    const svc = await makeService();
    const src = writeSource('delta', '# Delta\n');
    fsSync.mkdirSync(path.join(src, '.git'), { recursive: true });
    await expect(svc.importSkill({ name: 'delta', source: src, operationId: 'imp-d1', basis }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });

    const e = await svc.readPublished('epsilon');
    const exportDir = path.join(tmpDir, 'export-epsilon');
    await svc.exportSkillVersion({ name: 'epsilon', version: e.sourceVersion, destination: exportDir });
    expect(fsSync.existsSync(path.join(exportDir, '.git'))).toBe(false);
    expect(await svc.formatPublishedForContext()).not.toContain('.git');
  });

  it('Phase 1921 Step D：读取 v1 后发布 v2，v1 身份导出仍得 v1（版本身份=不可变句柄）', async () => {
    seedLiveSkill('alpha', '# Alpha v1\n');
    const svc = await makeService();
    const v1 = (await svc.readPublished('alpha')).sourceVersion;

    // 后续发布推进到 v2
    const r = await svc.importSkill({ name: 'alpha', source: writeSource('alpha', '# Alpha v2\n'), operationId: 'imp-a2', basis });
    expect(r.kind).toBe('published');
    expect((await svc.readPublished('alpha')).sourceVersion).not.toBe(v1);

    // 旧版本身份导出仍得 v1 字节（不受后续发布影响）；当前读取是 v2
    const dirV1 = path.join(tmpDir, 'export-v1');
    await svc.exportSkillVersion({ name: 'alpha', version: v1, destination: dirV1 });
    expect(fsSync.readFileSync(path.join(dirV1, 'SKILL.md'), 'utf8')).toContain('# Alpha v1');
    expect(await svc.loadPublished('alpha')).toContain('# Alpha v2');
    // 重启后旧身份依然可导出（不可变 commit 跨重启有效）
    const svc2 = await makeService();
    const dirV1b = path.join(tmpDir, 'export-v1-restart');
    await svc2.exportSkillVersion({ name: 'alpha', version: v1, destination: dirV1b });
    expect(fsSync.readFileSync(path.join(dirV1b, 'SKILL.md'), 'utf8')).toContain('# Alpha v1');
  });

  it('import 参数校验：病态技能名/无 SKILL.md/空依据 typed 拒绝', async () => {
    const svc = await makeService();
    const src = writeSource('zeta', '# Zeta\n');
    await expect(svc.importSkill({ name: 'zeta', source: src, operationId: '', basis }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(svc.importSkill({ name: 'zeta', source: src, operationId: 'imp-z', basis: { actor: '', reason: 'r', sourceRefs: [] } }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(svc.importSkill({ name: 'Bad_Name', source: src, operationId: 'imp-z0', basis }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
    const empty = path.join(tmpDir, 'sources', 'no-skillmd');
    fsSync.mkdirSync(empty, { recursive: true });
    await expect(svc.importSkill({ name: 'zeta', source: empty, operationId: 'imp-z2', basis }))
      .rejects.toMatchObject({ kind: 'invalid_argument' });
    await expect(svc.readPublished('Bad_Name')).rejects.toMatchObject({ kind: 'invalid_argument' });
  });

  it('同技能并发 import：一方发布，晚到者 conflict 且候选保留（确定性屏障）', async () => {
    // 服务 A（正常 exec）先建好库；服务 B 注入 exec 屏障：B 的 publish commit-tree
    // 时刻先让 A 完整发布同技能新版本，B 的 CAS 因此落空 → 重判路径基准 → conflict
    await makeService();
    // 同名技能不同源目录（技能名 = source basename，目录必须区分，否则互相覆写）
    const srcA = writeSource('a/eta', '# Eta from A\n');
    const srcB = writeSource('b/eta', '# Eta from B\n');

    const svcA = await makeService();
    let barrierArmed = true;
    const barrierExec = (async (file: string, args: string[], opts: unknown) => {
      // exec 实参带 --git-dir 前缀：按子命令匹配，只拦 B 的 publish 提交点
      if (barrierArmed && args.includes('commit-tree') && args.some(a => typeof a === 'string' && a.startsWith('publish eta'))) {
        barrierArmed = false;
        const r = await svcA.importSkill({ name: 'eta', source: srcA, operationId: 'imp-eta-A', basis });
        expect(r.kind).toBe('published');
      }
      return realExec(file as 'git', args, opts as never);
    }) as typeof realExec;
    const svcB = await makeService({ exec: barrierExec });

    const rB = await svcB.importSkill({ name: 'eta', source: srcB, operationId: 'imp-eta-B', basis });
    expect(rB.kind).toBe('conflict');
    if (rB.kind === 'conflict') {
      expect(rB.current).toBe((await svcB.readPublished('eta')).sourceVersion);
      expect(rB.retainedCandidate).toBe(readImportCandidate('imp-eta-B'));
      // 候选保留可达：内容仍可读（不删除 loser 分支）
      expect(git(repositoryDir(), 'show', `${rB.retainedCandidate}:eta/SKILL.md`)).toContain('# Eta from B');
    }
    // winner 内容可正常读取；晚到者不覆盖
    expect(await svcA.loadPublished('eta')).toContain('# Eta from A');
    // 同 operationId 重放同一冲突结果
    const replay = await svcB.importSkill({ name: 'eta', source: srcB, operationId: 'imp-eta-B', basis });
    expect(replay).toEqual(rB);
  });
});
