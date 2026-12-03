/**
 * Phase 2304 Step C：安装业务 owner 直调验收。
 *
 * - createSkillInstallations 构造零 I/O（不建目录、不碰 fsFactory）；
 * - 坏 claim / 未知 schema / 异 source 在版本 factory 之前拒绝，原 claim 零改写；
 * - 本地来源双目标真实可消费（Motion registry + 版本池固定版本读取）；
 * - 池来源固定 begin 读到的 v1，并发发布 v2 不改变本次安装；
 * - 首次预检后插入旧 claim 的竞态窗口仍拒绝接管（第二次预检）。
 *
 * 版本服务只经同模块 createSkillVersions 的真实结果，测试使用 module spy 外包装
 * 选定导出/import 行为，不新建测试专用安装实现。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillInstallations,
  createSkillVersions,
  SkillInstallationError,
  SkillSystem,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { wrapSkillVersions, withVersions } from '../../helpers/skill-install-versions.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const SKILL_MD = (name: string, desc: string, body: string) =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

describe('phase 2304 Step C: SkillSystem installation owner', () => {
  let tmpDir: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  const defaultFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

  function paths(): {
    motionDir: string;
    localSkillsDirectory: string;
    localInstallationDirectory: string;
    clawspace: string;
    poolDir: string;
  } {
    const motionDir = path.join(tmpDir, '.chestnut', 'motion');
    const clawspace = path.join(motionDir, 'clawspace');
    return {
      motionDir,
      localSkillsDirectory: path.join(motionDir, 'skills'),
      localInstallationDirectory: path.join(tmpDir, '.chestnut', 'skill-install', 'local'),
      clawspace,
      poolDir: path.join(clawspace, 'dispatch-skills'),
    };
  }

  function makeInstallations(
    factory: (baseDir: string) => FileSystem = defaultFactory,
  ) {
    const p = paths();
    return createSkillInstallations({
      fsFactory: factory,
      audit: makeAudit().audit,
      localSkillsDirectory: p.localSkillsDirectory,
      localInstallationDirectory: p.localInstallationDirectory,
      versions: {
        repositoryDir: p.poolDir,
        workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
        stateDir: path.join(p.clawspace, '.dispatch-version-state'),
      },
    });
  }

  function makeSource(parent: string, version: string): string {
    const src = path.join(tmpDir, parent, 'myskill');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), SKILL_MD('myskill', `desc ${version}`, `# myskill ${version}\n`));
    fs.writeFileSync(path.join(src, 'run.sh'), `echo ${version}\n`);
    return src;
  }

  function claimPath(): string {
    return path.join(paths().localInstallationDirectory, '.myskill.installing');
  }

  async function readPool(name = 'myskill'): Promise<string> {
    const p = paths();
    const versions = await createSkillVersions({
      repositoryDir: p.poolDir,
      workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
      stateDir: path.join(p.clawspace, '.dispatch-version-state'),
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    return versions.loadPublished(name);
  }

  it('constructor performs zero I/O', async () => {
    tmpDir = await createTrackedTempDir('skill-install-owner-');
    let factoryCalls = 0;
    createSkillInstallations({
      fsFactory: () => { factoryCalls++; throw new Error('fsFactory must not be called during construction'); },
      audit: makeAudit().audit,
      localSkillsDirectory: path.join(tmpDir, 'motion', 'skills'),
      localInstallationDirectory: path.join(tmpDir, 'skill-install', 'local'),
      versions: {
        repositoryDir: path.join(tmpDir, 'pool'),
        workspaceParent: path.join(tmpDir, 'workspaces'),
        stateDir: path.join(tmpDir, 'state'),
      },
    });
    expect(factoryCalls).toBe(0);
    expect(fs.existsSync(path.join(tmpDir, 'skill-install'))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, 'pool'))).toBe(false);
  });

  it('rejects a malformed claim before creating version resources', async () => {
    tmpDir = await createTrackedTempDir('skill-install-owner-');
    fs.mkdirSync(paths().localInstallationDirectory, { recursive: true });
    fs.writeFileSync(claimPath(), '{corrupted');
    const src = makeSource('a', 'v1');
    let factoryCalls = 0;
    wrapSkillVersions((real) => { factoryCalls++; return real; });

    const failure = await makeInstallations().installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('unsupported_record');
    expect((failure as SkillInstallationError).message).toMatch(/malformed/);
    expect(factoryCalls).toBe(0);
    expect(fs.readFileSync(claimPath(), 'utf-8')).toBe('{corrupted');
  });

  it('rejects an unknown schema and a foreign source claim without rewriting them', async () => {
    tmpDir = await createTrackedTempDir('skill-install-owner-');
    const src = makeSource('a', 'v1');
    fs.mkdirSync(paths().localInstallationDirectory, { recursive: true });

    const unknown = {
      schema_version: 9,
      token: 't',
      id: 'i-unknown',
      skillName: 'myskill',
      source: src,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      targets: [{ id: 'user', state: 'pending', preState: 'absent' }],
    };
    const unknownBytes = JSON.stringify(unknown, null, 2);
    fs.writeFileSync(claimPath(), unknownBytes);
    let factoryCalls = 0;
    wrapSkillVersions((real) => { factoryCalls++; return real; });
    const unknownFailure = await makeInstallations().installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(unknownFailure).toBeInstanceOf(SkillInstallationError);
    expect((unknownFailure as SkillInstallationError).kind).toBe('unsupported_record');
    expect((unknownFailure as SkillInstallationError).message).toMatch(/unsupported schema version/);
    expect(factoryCalls).toBe(0);
    expect(fs.readFileSync(claimPath(), 'utf-8')).toBe(unknownBytes);

    const foreign = {
      schema_version: 4,
      token: 't2',
      id: 'i-foreign',
      skillName: 'myskill',
      source: path.join(tmpDir, 'other', 'myskill'),
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      targets: [{ id: 'user', state: 'pending', preState: 'absent' }],
    };
    const foreignBytes = JSON.stringify(foreign, null, 2);
    fs.writeFileSync(claimPath(), foreignBytes);
    const foreignFailure = await makeInstallations().installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(foreignFailure).toBeInstanceOf(SkillInstallationError);
    expect((foreignFailure as SkillInstallationError).kind).toBe('conflict');
    expect((foreignFailure as SkillInstallationError).message).toMatch(/different source payload/);
    expect(factoryCalls).toBe(0);
    expect(fs.readFileSync(claimPath(), 'utf-8')).toBe(foreignBytes);
  });

  it('installs both local targets and both real readers consume the content', async () => {
    tmpDir = await createTrackedTempDir('skill-install-owner-');
    const src = makeSource('a', 'v1');
    const result = await makeInstallations().installFromDirectory({ sourceDirectory: src });

    expect(result.name).toBe('myskill');
    expect(result.resumed).toBe(false);
    expect(result.sourceVersion).toBeUndefined();
    expect(result.targets.map((t) => [t.kind, t.state])).toEqual([
      ['directory', 'published'],
      ['version_pool', 'published'],
    ]);
    expect(result.targets[0].existedBefore).toBe(false);
    expect(result.targets[1].existedBefore).toBe(false);
    expect(result.diagnostics).toEqual([]);

    const p = paths();
    expect(fs.readFileSync(path.join(p.localSkillsDirectory, 'myskill', 'SKILL.md'), 'utf-8'))
      .toContain('# myskill v1');
    expect(await readPool()).toContain('# myskill v1');

    const registry = new SkillSystem(new NodeFileSystem({ baseDir: p.motionDir }), 'skills', makeAudit().audit);
    await registry.ensureLoaded();
    expect(registry.formatForContext()).toContain('myskill');
    expect(registry.formatForContext()).toContain('desc v1');
    expect(fs.existsSync(claimPath())).toBe(false);
  });

  it('fixes the pool source at the begin-read version while a concurrent v2 is published', async () => {
    tmpDir = await createTrackedTempDir('skill-install-owner-');
    await makeInstallations().installFromDirectory({ sourceDirectory: makeSource('a', 'v1') });
    const p = paths();
    const versions = await createSkillVersions({
      repositoryDir: p.poolDir,
      workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
      stateDir: path.join(p.clawspace, '.dispatch-version-state'),
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    const v1 = (await versions.readPublished('myskill')).sourceVersion;

    const srcV2 = makeSource('b', 'v2');
    let publishedV2 = false;
    const exported: string[] = [];
    wrapSkillVersions((real) => withVersions(real, {
      exportSkillVersion: async (input) => {
        exported.push(input.version);
        if (!publishedV2) {
          publishedV2 = true;
          const published = await real.importSkill({
            name: 'myskill',
            source: srcV2,
            operationId: 'concurrent-v2',
            basis: { actor: 'user-install', reason: 'concurrent v2 publish', sourceRefs: [srcV2] },
          });
          expect(published.kind).toBe('published');
        }
        return real.exportSkillVersion(input);
      },
    }));

    const clawSkills = path.join(tmpDir, '.chestnut', 'claws', 'bob', 'skills');
    fs.mkdirSync(clawSkills, { recursive: true });
    const result = await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: clawSkills });

    expect(exported).toEqual([v1]);
    expect(result.sourceVersion).toBe(v1);
    expect(fs.readFileSync(path.join(clawSkills, 'myskill', 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
    expect(await readPool()).toContain('# myskill v2');
  });

  it('rejects an old claim inserted after the first preflight without taking over', async () => {
    tmpDir = await createTrackedTempDir('skill-install-owner-');
    const src = makeSource('a', 'v1');
    fs.mkdirSync(paths().localInstallationDirectory, { recursive: true });
    const legacy = {
      schema_version: 2,
      token: 'tok-race',
      id: 'install-race',
      skillName: 'myskill',
      source: src,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      targets: [
        { id: 'user', state: 'publishing', preState: 'absent' },
        { id: 'dispatch', state: 'pending', preState: 'absent' },
      ],
    };
    const legacyBytes = JSON.stringify(legacy, null, 2);
    fs.writeFileSync(claimPath(), legacyBytes);

    let reads = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) !== path.resolve(paths().localInstallationDirectory)) return real;
      const originalRead = real.readSync.bind(real);
      real.readSync = (rel: string) => {
        if (rel === '.myskill.installing' && reads === 0) {
          reads++;
          const err = new Error('simulated pre-check absent') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return originalRead(rel);
      };
      return real;
    };

    let factoryCalls = 0;
    wrapSkillVersions((real) => { factoryCalls++; return real; });
    const failure = await makeInstallations(factory).installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('unsupported_record');
    expect((failure as SkillInstallationError).message).toMatch(/legacy workspace skills target/);
    // 竞态路径不谎称 factory 零调用；旧 claim 必须零改写、无接管。
    expect(factoryCalls).toBe(1);
    expect(fs.readFileSync(claimPath(), 'utf-8')).toBe(legacyBytes);
    expect(fs.existsSync(path.join(paths().localSkillsDirectory, 'myskill'))).toBe(false);
  });
});
