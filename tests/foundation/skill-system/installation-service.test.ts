/**
 * Phase 2304 Step C：安装业务 owner 直调验收。
 *
 * - createSkillInstallations 构造零 I/O（不建目录、不碰 fsFactory）；
 * - 坏 claim / 未知 schema / 异 source 在版本 factory 之前拒绝，原 claim 零改写；
 * - 本地来源双目标真实可消费（Motion registry + 版本池固定版本读取）；
 * - 池来源固定 begin 读到的 v1，并发发布 v2 不改变本次安装；
 * - 首次预检后插入旧 claim 的竞态窗口仍拒绝接管（第二次预检）。
 *
 * 版本服务只经同模块 createSkillVersions 的真实结果，测试使用 module spy 验证
 * 延迟创建/同实例复用，或外包装选定导出/import 行为，不新建测试专用安装实现。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import { createAuditWriter, type AuditLog } from '../../../src/foundation/audit/index.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillInstallations,
  createSkillVersions,
  SkillInstallationError,
  SkillSystem,
  type SkillVersions,
} from '../../../src/foundation/skill-system/index.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import { SKILL_COMMIT_PROOF } from '../../../src/foundation/skill-system/skill-paths.js';
import * as versionService from '../../../src/foundation/skill-system/version-service.js';
import { makeAudit } from '../../helpers/audit.js';
import { wrapSkillVersions, withVersions } from '../../helpers/skill-install-versions.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const SKILL_MD = (name: string, desc: string, body: string) =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;
const originalCreateSkillVersions = versionService.createSkillVersions;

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
      claimPath: path.join(tmpDir, '.chestnut', 'skill-install', 'local', '.myskill.installing'),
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
        routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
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
      routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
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
        routingDir: path.join(path.dirname(path.join(tmpDir, 'state')), '.dispatch-pool-routing'),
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
    expect(result.targets[0]).not.toHaveProperty('existedBefore');
    expect(result.targets[1]).not.toHaveProperty('existedBefore');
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
      routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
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
    // 第二次只读预检在版本 factory 前拒绝旧 claim；旧 claim 必须零改写、无接管。
    expect(factoryCalls).toBe(0);
    expect(fs.readFileSync(claimPath(), 'utf-8')).toBe(legacyBytes);
    expect(fs.existsSync(path.join(paths().localSkillsDirectory, 'myskill'))).toBe(false);
  });
});

/* ============================ Phase 2304 Step H ============================ */

describe('phase 2304 Step H: recovery source follows the actual branch', () => {
  let tmpDir: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  const defaultFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

  function paths() {
    const motionDir = path.join(tmpDir, '.chestnut', 'motion');
    const clawspace = path.join(motionDir, 'clawspace');
    const bobSkills = path.join(tmpDir, '.chestnut', 'claws', 'bob', 'skills');
    return {
      motionDir,
      localSkillsDirectory: path.join(motionDir, 'skills'),
      localInstallationDirectory: path.join(tmpDir, '.chestnut', 'skill-install', 'local'),
      claimPath: path.join(tmpDir, '.chestnut', 'skill-install', 'local', '.myskill.installing'),
      clawspace,
      poolDir: path.join(clawspace, 'dispatch-skills'),
      bobSkills,
      bobClaim: path.join(bobSkills, '.myskill.installing'),
      bobTarget: path.join(bobSkills, 'myskill'),
    };
  }

  function makeInstallations(
    factory: (baseDir: string) => FileSystem = defaultFactory,
    audit: AuditLog = makeAudit().audit,
  ) {
    const p = paths();
    return createSkillInstallations({
      fsFactory: factory,
      audit,
      localSkillsDirectory: p.localSkillsDirectory,
      localInstallationDirectory: p.localInstallationDirectory,
      versions: {
        repositoryDir: p.poolDir,
        workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
        stateDir: path.join(p.clawspace, '.dispatch-version-state'),
        routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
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

  async function poolVersions(): Promise<SkillVersions> {
    const p = paths();
    return createSkillVersions({
      repositoryDir: p.poolDir,
      workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
      stateDir: path.join(p.clawspace, '.dispatch-version-state'),
      routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
  }

  async function publishPool(parent: string, version: string): Promise<string> {
    await makeInstallations().installFromDirectory({ sourceDirectory: makeSource(parent, version) });
    return (await poolVersions()).readPublished('myskill').then((r) => r.sourceVersion);
  }

  function manifestOf(dirAbs: string): { path: string; size: number; sha256: string }[] {
    const out: { path: string; size: number; sha256: string }[] = [];
    const walk = (rel: string): void => {
      for (const name of fs.readdirSync(path.join(dirAbs, rel))) {
        const r = rel === '' ? name : `${rel}/${name}`;
        const st = fs.statSync(path.join(dirAbs, r));
        if (st.isDirectory()) { walk(r); continue; }
        const content = fs.readFileSync(path.join(dirAbs, r));
        out.push({ path: r, size: content.length, sha256: sha256Hex(content.toString('utf-8')) });
      }
    };
    walk('');
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  function killHolder(claimFile: string): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }

  function writeClaim(claimFile: string, intent: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(claimFile), { recursive: true });
    fs.writeFileSync(claimFile, JSON.stringify(intent, null, 2));
  }

  function legacyIntent(v1Manifest: { path: string; size: number; sha256: string }[], snapshot?: string) {
    return {
      schema_version: 2,
      token: 'tok-legacy',
      id: 'install-legacy',
      skillName: 'myskill',
      source: 'dispatch://myskill',
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: v1Manifest,
      ...(snapshot !== undefined ? { sourceSnapshot: snapshot } : {}),
      targets: [{ id: 'claw', state: 'pending', preState: 'absent' }],
    };
  }

  async function failingProofInstall(): Promise<{ intent: Record<string, unknown>; payload: string }> {
    const p = paths();
    const injected = Object.assign(new Error('proof delete EACCES'), { code: 'EACCES' });
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.bobSkills)) {
        const originalDelete = real.deleteSync.bind(real);
        real.deleteSync = (rel: string) => {
          if (rel === `myskill/${SKILL_COMMIT_PROOF}`) throw injected;
          return originalDelete(rel);
        };
      }
      return real;
    };
    const failure = await makeInstallations(factory)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('cleanup_incomplete');
    const intent = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    expect(intent.targets.every((t: { state: string }) => t.state === 'published')).toBe(true);
    const payload = fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8');
    return { intent, payload };
  }

  it.each(['complete', 'corrupt'] as const)(
    'F COV1 fixed-version %s snapshot needs no version resources',
    async (snapshotState) => {
      tmpDir = await createTrackedTempDir(`skill-install-f-fixed-${snapshotState}-`);
      const p = paths();
      const v1 = await publishPool('a', 'v1');
      fs.mkdirSync(p.bobSkills, { recursive: true });
      const snapshotName = '.skill-srcsnap-myskill-fixed-complete';
      const snapshot = path.join(p.bobSkills, snapshotName);
      await (await poolVersions()).exportSkillVersion({
        name: 'myskill', version: v1, destination: snapshot,
      });
      const originalManifest = manifestOf(snapshot);
      expect(originalManifest.map((file) => file.path)).toEqual(['run.sh', 'SKILL.md']);
      const intent = {
        ...legacyIntent(originalManifest, snapshotName),
        schema_version: 3,
        id: 'install-fixed-snapshot',
        sourceVersion: v1,
      };
      writeClaim(p.bobClaim, intent);
      if (snapshotState === 'corrupt') {
        fs.writeFileSync(path.join(snapshot, 'run.sh'), 'echo corrupted\n');
      }
      const factorySpy = vi.spyOn(versionService, 'createSkillVersions')
        .mockRejectedValue(new Error('version resources must not be initialized'));
      const audit = makeAudit();
      const installations = makeInstallations(defaultFactory, audit.audit);

      if (snapshotState === 'corrupt') {
        const failure = await installations.installPublished({
          name: 'myskill', targetSkillsDirectory: p.bobSkills,
        }).then(() => undefined, (error: unknown) => error);
        expect(failure).toBeInstanceOf(SkillInstallationError);
        const typed = failure as SkillInstallationError;
        expect(typed.kind).toBe('conflict');
        expect(typed.details.operationId).toBe(intent.id);
        expect(typed.details.sourceVersion).toBe(v1);
        expect(typed.details.evidence).toEqual(expect.arrayContaining([snapshot, path.basename(p.bobClaim)]));
        expect(factorySpy).not.toHaveBeenCalled();
        const retained = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
        expect(retained).toMatchObject({
          id: intent.id, source: intent.source, sourceVersion: v1,
          manifest: originalManifest, sourceSnapshot: snapshotName,
          targets: [{ id: 'claw', state: 'pending', preState: 'absent' }],
        });
        expect(fs.readFileSync(path.join(snapshot, 'SKILL.md'), 'utf-8'))
          .toBe(SKILL_MD('myskill', 'desc v1', '# myskill v1\n'));
        expect(fs.readFileSync(path.join(snapshot, 'run.sh'), 'utf-8')).toBe('echo corrupted\n');
        expect(fs.existsSync(p.bobTarget)).toBe(false);
        expect(audit.events.some(([event]) => event === 'skill_install_completed')).toBe(false);
        expect(audit.events.some(([event, ...cols]) =>
          event === 'skill_install_failed' && cols.includes(`operation_id=${intent.id}`))).toBe(true);
        return;
      }

      const result = await installations.installPublished({
        name: 'myskill', targetSkillsDirectory: p.bobSkills,
      });
      const expectedTargets = [{ kind: 'directory', directory: p.bobTarget, state: 'published' }];
      expect(factorySpy).not.toHaveBeenCalled();
      expect(result.operationId).toBe(intent.id);
      expect(result.sourceVersion).toBe(v1);
      expect(result.resumed).toBe(true);
      expect(result.targets).toEqual(expectedTargets);
      expect(result.diagnostics).toEqual([]);
      expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8'))
        .toBe(SKILL_MD('myskill', 'desc v1', '# myskill v1\n'));
      expect(fs.readFileSync(path.join(p.bobTarget, 'run.sh'), 'utf-8')).toBe('echo v1\n');
      expect(fs.existsSync(p.bobClaim)).toBe(false);
      expect(fs.existsSync(snapshot)).toBe(false);
      expect(fs.existsSync(path.join(p.bobTarget, SKILL_COMMIT_PROOF))).toBe(false);
      const completed = audit.events.filter(([event, ...cols]) =>
        event === 'skill_install_completed' && cols.includes(`operation_id=${intent.id}`));
      expect(completed).toHaveLength(1);
      const payloadColumn = completed[0].find((col) =>
        typeof col === 'string' && col.startsWith('payload='));
      expect(payloadColumn).toBeDefined();
      expect(JSON.parse(String(payloadColumn).slice('payload='.length))).toMatchObject({
        operation_id: intent.id, source_version: v1, targets: expectedTargets,
      });
    },
  );

  it.each([
    ['local', 'complete'], ['local', 'missing'], ['local', 'corrupt'],
    ['pool', 'complete'], ['pool', 'missing'], ['pool', 'corrupt'],
  ] as const)(
    'G COV2 %s all-published recovery with %s snapshot needs no version resources',
    async (mode, snapshotState) => {
      tmpDir = await createTrackedTempDir(`skill-install-g-${mode}-${snapshotState}-`);
      const p = paths();
      const source = makeSource('a', 'v1');
      const v1 = mode === 'pool' ? await publishPool('a', 'v1') : undefined;
      const claim = mode === 'local' ? p.claimPath : p.bobClaim;
      const claimParent = path.dirname(claim);
      const target = mode === 'local' ? path.join(p.localSkillsDirectory, 'myskill') : p.bobTarget;
      const claimError = new Error('stop at final claim deletion');
      let claimDeleteHits = 0;
      const interruptedFactory = (baseDir: string): FileSystem => {
        const real = defaultFactory(baseDir);
        if (path.resolve(baseDir) === path.resolve(claimParent)) {
          const originalDelete = real.deleteSync.bind(real);
          real.deleteSync = (rel: string) => {
            if (rel === path.basename(claim)) {
              claimDeleteHits++;
              throw claimError;
            }
            return originalDelete(rel);
          };
        }
        return real;
      };
      const firstService = makeInstallations(interruptedFactory);
      const first = mode === 'local'
        ? await firstService.installFromDirectory({ sourceDirectory: source })
        : await firstService.installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
      expect(claimDeleteHits).toBe(1);
      expect(first.diagnostics).toEqual(expect.arrayContaining([
        expect.objectContaining({ stage: 'claim_release', error: claimError }),
      ]));
      const original = JSON.parse(fs.readFileSync(claim, 'utf-8'));
      expect(original.id).toBe(first.operationId);
      expect(original.sourceVersion).toBe(v1);
      expect(original.targets.map((item: { state: string }) => item.state))
        .toEqual(mode === 'local' ? ['published', 'published'] : ['published']);
      expect(typeof original.sourceSnapshot).toBe('string');
      const snapshot = path.join(claimParent, String(original.sourceSnapshot));
      // 正常终结顺序已清理快照和proof，故障只留下真实all-published claim。
      expect(fs.existsSync(snapshot)).toBe(false);
      expect(fs.existsSync(path.join(target, SKILL_COMMIT_PROOF))).toBe(false);
      if (snapshotState !== 'missing') {
        fs.mkdirSync(snapshot);
        fs.copyFileSync(path.join(source, 'SKILL.md'), path.join(snapshot, 'SKILL.md'));
        fs.copyFileSync(path.join(source, 'run.sh'), path.join(snapshot, 'run.sh'));
        expect(manifestOf(snapshot)).toEqual(original.manifest);
        if (snapshotState === 'corrupt') {
          fs.writeFileSync(path.join(snapshot, 'run.sh'), 'echo corrupted snapshot\n');
          expect(manifestOf(snapshot)).not.toEqual(original.manifest);
        }
      }
      killHolder(claim);
      const editedBody = '# user changed the delivered skill\n';
      const editedRun = 'echo user changed the delivered script\n';
      fs.writeFileSync(path.join(target, 'SKILL.md'), editedBody);
      fs.writeFileSync(path.join(target, 'run.sh'), editedRun);
      // 必须在准备结束后注入；恢复用新服务，不能复用第一轮已取得的资源。
      const factorySpy = vi.spyOn(versionService, 'createSkillVersions')
        .mockRejectedValue(new Error('version resources must not be initialized'));
      const audit = makeAudit();
      const recovering = makeInstallations(defaultFactory, audit.audit);
      const result = mode === 'local'
        ? await recovering.installFromDirectory({ sourceDirectory: source })
        : await recovering.installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
      const expectedTargets = mode === 'local'
        ? [
          { kind: 'directory', directory: target, state: 'published' },
          { kind: 'version_pool', directory: path.join(p.poolDir, 'myskill'), state: 'published' },
        ]
        : [{ kind: 'directory', directory: target, state: 'published' }];
      expect(factorySpy).not.toHaveBeenCalled();
      expect(result.operationId).toBe(original.id);
      expect(result.sourceVersion).toBe(v1);
      expect(result.resumed).toBe(true);
      expect(result.targets).toEqual(expectedTargets);
      expect(result.diagnostics).toEqual([]);
      expect(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf-8')).toBe(editedBody);
      expect(fs.readFileSync(path.join(target, 'run.sh'), 'utf-8')).toBe(editedRun);
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.existsSync(snapshot)).toBe(false);
      expect(fs.existsSync(path.join(target, SKILL_COMMIT_PROOF))).toBe(false);
      const completed = audit.events.filter(([event, ...cols]) =>
        event === 'skill_install_completed' && cols.includes(`operation_id=${original.id}`));
      expect(completed).toHaveLength(1);
      const payloadColumn = completed[0].find((col) =>
        typeof col === 'string' && col.startsWith('payload='));
      expect(payloadColumn).toBeDefined();
      expect(JSON.parse(String(payloadColumn).slice('payload='.length))).toMatchObject({
        operation_id: original.id, source_version: v1 ?? null, targets: expectedTargets,
      });
    },
  );

  it('H01 all-published recovery performs zero version resource creation', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h01-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const { intent, payload } = await failingProofInstall();
    expect(intent.sourceVersion).toBe(v1);
    killHolder(p.bobClaim);
    for (const name of fs.readdirSync(p.bobSkills).filter((n) => n.startsWith('.skill-srcsnap-'))) {
      fs.rmSync(path.join(p.bobSkills, name), { recursive: true, force: true });
    }

    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async () => {
      factoryCalls++;
      throw new Error('version resources must not be initialized');
    });

    const result = await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(factoryCalls).toBe(0);
    expect(result.operationId).toBe(intent.id);
    expect(result.sourceVersion).toBe(v1);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toBe(payload);
    expect(fs.existsSync(p.bobClaim)).toBe(false);
    expect(fs.existsSync(path.join(p.bobTarget, SKILL_COMMIT_PROOF))).toBe(false);
    expect(fs.readdirSync(p.bobSkills).some((n) => n.startsWith('.skill-srcsnap-'))).toBe(false);
  });

  it('J05 legacy single-target alias recovery reports published in result and COMPLETED', async () => {
    tmpDir = await createTrackedTempDir('skill-install-j05-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const { intent, payload } = await failingProofInstall();
    expect(intent.sourceVersion).toBe(v1);
    killHolder(p.bobClaim);
    for (const name of fs.readdirSync(p.bobSkills).filter((n) => n.startsWith('.skill-srcsnap-'))) {
      fs.rmSync(path.join(p.bobSkills, name), { recursive: true, force: true });
    }

    // 只改记录目标别名为历史单目标 id；执行侧 resolver 仍按位置兼容。
    const before = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    before.targets[0].id = 'claw';
    fs.writeFileSync(p.bobClaim, JSON.stringify(before, null, 2));

    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async () => {
      factoryCalls++;
      throw new Error('version resources must not be initialized');
    });
    const audit = createAuditWriter(new NodeFileSystem({ baseDir: tmpDir }), 'audit.tsv');
    const result = await makeInstallations(defaultFactory, audit).installPublished({
      name: 'myskill',
      targetSkillsDirectory: p.bobSkills,
    });

    expect(factoryCalls).toBe(0);
    expect(result.operationId).toBe(before.id);
    expect(result.sourceVersion).toBe(v1);
    expect(result.targets[0]?.state).toBe('published');
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toBe(payload);
    expect(fs.existsSync(p.bobClaim)).toBe(false);
    expect(fs.existsSync(path.join(p.bobTarget, SKILL_COMMIT_PROOF))).toBe(false);

    const completed = fs.readFileSync(path.join(tmpDir, 'audit.tsv'), 'utf-8')
      .split('\n').filter(Boolean).map((line) => line.split('\t'))
      .filter((cols) => cols[2] === 'skill_install_completed'
        && cols.includes(`operation_id=${before.id}`)).at(-1);
    expect(completed).toBeDefined();
    const payloadColumn = completed?.find((col) => col.startsWith('payload='));
    expect(payloadColumn).toBeDefined();
    expect(JSON.parse(payloadColumn!.slice('payload='.length)).targets)
      .toMatchObject([{ state: 'published' }]);
  });

  it('H02 fixed-version recovery exports only the recorded v1 when latest query fails', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h02-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const crash = new Error('simulated export crash');
    let crashed = false;
    const crashSpy = wrapSkillVersions((real) => withVersions(real, {
      exportSkillVersion: async (input) => {
        if (!crashed) { crashed = true; throw crash; }
        return real.exportSkillVersion(input);
      },
    }));
    const first = await makeInstallations()
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    crashSpy.mockRestore();
    expect(first).toBeInstanceOf(SkillInstallationError);
    const claim = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    expect(claim.sourceVersion).toBe(v1);
    expect(claim.manifest).toEqual([]);

    await publishPool('b', 'v2');
    killHolder(p.bobClaim);

    let readHits = 0;
    const exported: string[] = [];
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async () => { readHits++; throw new Error('latest must not be read'); },
      exportSkillVersion: async (input) => { exported.push(input.version); return real.exportSkillVersion(input); },
    }));

    const result = await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(readHits).toBe(0);
    expect(exported).toEqual([v1]);
    expect(result.sourceVersion).toBe(v1);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
  });

  it('H03 fixed-version export failure is source_version_unavailable with the original cause', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h03-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const crash = new Error('simulated export crash');
    let crashed = false;
    const crashSpy = wrapSkillVersions((real) => withVersions(real, {
      exportSkillVersion: async (input) => {
        if (!crashed) { crashed = true; throw crash; }
        return real.exportSkillVersion(input);
      },
    }));
    await expect(makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills }))
      .rejects.toThrow(/cannot be exported/);
    crashSpy.mockRestore();
    killHolder(p.bobClaim);

    const injected = Object.assign(new Error('simulated v1 export failure'), { code: 'EIO' });
    let readHits = 0;
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async () => { readHits++; throw new Error('latest must not be read'); },
      exportSkillVersion: async () => { throw injected; },
    }));

    const failure = await makeInstallations()
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('source_version_unavailable');
    expect(typed.cause).toBe(injected);
    expect(readHits).toBe(0);
    expect(fs.readFileSync(p.bobClaim, 'utf-8')).toContain(v1);
    expect(fs.existsSync(p.bobTarget)).toBe(false);
  });

  it('H04a legacy with a complete snapshot reuses it with zero version resources', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h04a-');
    const p = paths();
    fs.mkdirSync(p.bobSkills, { recursive: true });
    const snapshot = path.join(p.bobSkills, '.skill-srcsnap-myskill-legacy');
    fs.mkdirSync(snapshot);
    fs.writeFileSync(path.join(snapshot, 'SKILL.md'), SKILL_MD('myskill', 'desc v1', '# myskill v1\n'));
    fs.writeFileSync(path.join(snapshot, 'run.sh'), 'echo v1\n');
    writeClaim(p.bobClaim, legacyIntent(manifestOf(snapshot), '.skill-srcsnap-myskill-legacy'));

    const claimWrites: string[] = [];
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.bobSkills)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          if (rel === '.myskill.installing') claimWrites.push(content);
          return originalWrite(rel, content);
        };
      }
      return real;
    };
    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async () => {
      factoryCalls++;
      throw new Error('version resources must not be initialized');
    });
    const audit = makeAudit();
    const result = await makeInstallations(factory, audit.audit)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });

    expect(factoryCalls).toBe(0);
    expect(result.operationId).toBe('install-legacy');
    expect(result.resumed).toBe(true);
    expect(result.sourceVersion).toBeUndefined();
    expect(claimWrites.length).toBeGreaterThan(0);
    expect(claimWrites.every((raw) => JSON.parse(raw).sourceVersion === undefined)).toBe(true);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8'))
      .toBe(SKILL_MD('myskill', 'desc v1', '# myskill v1\n'));
    expect(fs.readFileSync(path.join(p.bobTarget, 'run.sh'), 'utf-8')).toBe('echo v1\n');
    expect(fs.existsSync(p.bobClaim)).toBe(false);
    expect(fs.existsSync(snapshot)).toBe(false);
    const completed = audit.events.find(([type, ...cols]) =>
      type === 'skill_install_completed' && cols.includes('operation_id=install-legacy'));
    expect(completed).toBeDefined();
    const payloadColumn = completed?.find((col) => typeof col === 'string' && col.startsWith('payload='));
    expect(payloadColumn).toBeDefined();
    const completedPayload = JSON.parse(String(payloadColumn).slice('payload='.length));
    expect(completedPayload.source_version).toBeNull();
    expect(completedPayload).not.toHaveProperty('sourceVersion');
  });

  it('H04a corrupt complete snapshot stays conflict without initializing version resources', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h04a-corrupt-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    fs.mkdirSync(p.bobSkills, { recursive: true });
    const snapshot = path.join(p.bobSkills, '.skill-srcsnap-myskill-legacy');
    await (await poolVersions()).exportSkillVersion({ name: 'myskill', version: v1, destination: snapshot });
    writeClaim(p.bobClaim, legacyIntent(manifestOf(snapshot), '.skill-srcsnap-myskill-legacy'));
    fs.writeFileSync(path.join(snapshot, 'run.sh'), 'echo corrupted\n');
    const before = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));

    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async () => {
      factoryCalls++;
      throw new Error('version resources must not be initialized');
    });
    const failure = await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('conflict');
    expect(factoryCalls).toBe(0);
    const retained = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    expect(retained.id).toBe(before.id);
    expect(retained.source).toBe(before.source);
    expect(retained.sourceVersion).toBeUndefined();
    expect(retained.manifest).toEqual(before.manifest);
    expect(fs.readFileSync(path.join(snapshot, 'run.sh'), 'utf-8')).toBe('echo corrupted\n');
    expect(fs.existsSync(p.bobTarget)).toBe(false);
  });

  it('H04b legacy without snapshot selects v1 once as comparison material only', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h04b-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const exportDir = path.join(tmpDir, 'v1-export');
    await (await poolVersions()).exportSkillVersion({ name: 'myskill', version: v1, destination: exportDir });
    writeClaim(p.bobClaim, legacyIntent(manifestOf(exportDir)));

    let readHits = 0;
    const exported: string[] = [];
    const claimWrites: string[] = [];
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.bobSkills)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          if (rel === '.myskill.installing') claimWrites.push(content);
          return originalWrite(rel, content);
        };
      }
      return real;
    };
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async (name: string) => { readHits++; return real.readPublished(name); },
      exportSkillVersion: async (input) => { exported.push(input.version); return real.exportSkillVersion(input); },
    }));
    const result = await makeInstallations(factory)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(readHits).toBe(1);
    expect(exported).toEqual([v1]);
    expect(result.sourceVersion).toBeUndefined();
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
    expect(claimWrites.length).toBeGreaterThan(0);
    expect(claimWrites.every((raw) => JSON.parse(raw).sourceVersion === undefined)).toBe(true);
  });

  it('H04c legacy without snapshot and mismatching manifest is a preserved conflict', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h04c-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const exportDir = path.join(tmpDir, 'v1-export');
    await (await poolVersions()).exportSkillVersion({ name: 'myskill', version: v1, destination: exportDir });
    writeClaim(p.bobClaim, legacyIntent(manifestOf(exportDir)));
    await publishPool('b', 'v2');

    let readHits = 0;
    let exportHits = 0;
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async (name: string) => { readHits++; return real.readPublished(name); },
      exportSkillVersion: async (input) => { exportHits++; return real.exportSkillVersion(input); },
    }));
    const failure = await makeInstallations()
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('conflict');
    expect((failure as SkillInstallationError).message).toMatch(/different source payload/);
    expect(readHits).toBe(1);
    expect(exportHits).toBe(1);
    const retained = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    expect(retained.id).toBe('install-legacy');
    expect(retained.skillName).toBe('myskill');
    expect(retained.source).toBe('dispatch://myskill');
    expect(retained.sourceVersion).toBeUndefined();
    expect(fs.existsSync(p.bobTarget)).toBe(false);
  });

  it('H04d legacy all-published recovery performs zero version resource creation', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h04d-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    const exportDir = path.join(tmpDir, 'v1-export');
    await (await poolVersions()).exportSkillVersion({ name: 'myskill', version: v1, destination: exportDir });
    const intent = legacyIntent(manifestOf(exportDir));
    (intent.targets as { state: string }[])[0].state = 'published';
    writeClaim(p.bobClaim, intent);

    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async () => {
      factoryCalls++;
      throw new Error('version resources must not be initialized');
    });
    const result = await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(factoryCalls).toBe(0);
    expect(result.operationId).toBe('install-legacy');
    expect(result.sourceVersion).toBeUndefined();
    expect(fs.existsSync(p.bobClaim)).toBe(false);
  });

  it('mixed local recovery with a published pool completes only the directory without version resources', async () => {
    tmpDir = await createTrackedTempDir('skill-install-mixed-local-');
    const p = paths();
    const src = makeSource('a', 'v1');
    fs.mkdirSync(p.localInstallationDirectory, { recursive: true });
    const snapshotName = '.skill-srcsnap-myskill-mixed';
    const snapshot = path.join(p.localInstallationDirectory, snapshotName);
    fs.cpSync(src, snapshot, { recursive: true });
    writeClaim(p.claimPath, {
      schema_version: 4,
      token: 'tok-mixed',
      id: 'install-mixed',
      skillName: 'myskill',
      source: src,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: manifestOf(snapshot),
      sourceSnapshot: snapshotName,
      targets: [
        { id: 'user', state: 'pending', preState: 'absent' },
        { id: 'dispatch', state: 'published' },
      ],
    });

    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async () => {
      factoryCalls++;
      throw new Error('version resources must not be initialized');
    });
    const result = await makeInstallations().installFromDirectory({ sourceDirectory: src });

    expect(factoryCalls).toBe(0);
    expect(result.operationId).toBe('install-mixed');
    expect(result.resumed).toBe(true);
    expect(result.targets).toMatchObject([{ state: 'published' }, { state: 'published' }]);
    expect(fs.readFileSync(path.join(p.localSkillsDirectory, 'myskill', 'SKILL.md'), 'utf-8'))
      .toContain('# myskill v1');
    expect(fs.existsSync(p.claimPath)).toBe(false);
    expect(fs.existsSync(snapshot)).toBe(false);
  });

  it('H05 fresh pool install selects once and persists the claim before export', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h05-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    let readHits = 0;
    let exportHits = 0;
    const claimAtExport: { exists: boolean; sourceVersion?: string }[] = [];
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async (name: string) => { readHits++; return real.readPublished(name); },
      exportSkillVersion: async (input) => {
        exportHits++;
        const exists = fs.existsSync(p.bobClaim);
        claimAtExport.push({
          exists,
          ...(exists ? { sourceVersion: JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8')).sourceVersion } : {}),
        });
        return real.exportSkillVersion(input);
      },
    }));
    const result = await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(readHits).toBe(1);
    expect(exportHits).toBe(1);
    expect(claimAtExport).toEqual([{ exists: true, sourceVersion: v1 }]);
    expect(result.sourceVersion).toBe(v1);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
  });

  it('H05 fresh pool missing source still fails with one query and no claim', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h05b-');
    const p = paths();
    let readHits = 0;
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async (name: string) => { readHits++; return real.readPublished(name); },
    }));
    const failure = await makeInstallations()
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('source_missing');
    expect(readHits).toBe(1);
    expect(fs.existsSync(p.bobClaim)).toBe(false);
  });

  it('H06 claim disappears between preflight and protocol: fresh reselects current', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h06a-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const v2 = await publishPool('b', 'v2');
    expect(v2).not.toBe(v1);
    writeClaim(p.bobClaim, {
      schema_version: 3,
      token: 'tok-old',
      id: 'install-old',
      skillName: 'myskill',
      source: 'dispatch://myskill',
      sourceVersion: v1,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      sourceSnapshot: '.skill-srcsnap-myskill-old',
      targets: [{ id: 'claw', state: 'pending', preState: 'absent' }],
    });

    let preflightReads = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.bobSkills)) {
        const originalRead = real.readSync.bind(real);
        real.readSync = (rel: string) => {
          const raw = originalRead(rel);
          if (rel === '.myskill.installing' && preflightReads === 0) {
            preflightReads++;
            fs.rmSync(p.bobClaim);
          }
          return raw;
        };
      }
      return real;
    };

    let readHits = 0;
    const exported: string[] = [];
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async (name: string) => { readHits++; return real.readPublished(name); },
      exportSkillVersion: async (input) => { exported.push(input.version); return real.exportSkillVersion(input); },
    }));
    const result = await makeInstallations(factory)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(preflightReads).toBe(1);
    expect(readHits).toBe(1);
    expect(exported).toEqual([v2]);
    expect(result.sourceVersion).toBe(v2);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toContain('# myskill v2');
  });

  it('H06 losing the exclusive claim discards our fresh selection and recovers the winner', async () => {
    tmpDir = await createTrackedTempDir('skill-install-h06b-');
    const p = paths();
    const v1 = await publishPool('a', 'v1');
    const v2 = await publishPool('b', 'v2');
    const opponent = {
      schema_version: 3,
      token: 'tok-opponent',
      id: 'install-opponent',
      skillName: 'myskill',
      source: 'dispatch://myskill',
      sourceVersion: v1,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      sourceSnapshot: '.skill-srcsnap-myskill-opponent',
      targets: [{ id: 'claw', state: 'pending', preState: 'absent' }],
    };
    let exclusiveHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.bobSkills)) {
        const originalWrite = real.writeExclusiveSync.bind(real);
        real.writeExclusiveSync = (rel: string, content: string) => {
          if (rel === '.myskill.installing' && exclusiveHits === 0) {
            exclusiveHits++;
            fs.writeFileSync(p.bobClaim, JSON.stringify(opponent, null, 2));
          }
          return originalWrite(rel, content);
        };
      }
      return real;
    };

    let readHits = 0;
    const exported: string[] = [];
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async (name: string) => { readHits++; return real.readPublished(name); },
      exportSkillVersion: async (input) => { exported.push(input.version); return real.exportSkillVersion(input); },
    }));
    const result = await makeInstallations(factory)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(exclusiveHits).toBe(1);
    expect(readHits).toBe(1);
    expect(exported).toEqual([v1]);
    expect(result.operationId).toBe('install-opponent');
    expect(result.sourceVersion).toBe(v1);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
    expect(fs.existsSync(p.bobClaim)).toBe(false);
    expect(v2).not.toBe(v1);
  });


  it('concurrent installs on one service share the in-flight version resource promise', async () => {
    tmpDir = await createTrackedTempDir('skill-install-version-promise-');
    const p = paths();
    const makeNamedSource = (parent: string, name: string): string => {
      const src = path.join(tmpDir, parent, name);
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'SKILL.md'), SKILL_MD(name, `desc ${name}`, `# ${name}\n`));
      return src;
    };
    let factoryCalls = 0;
    let releaseFactory!: () => void;
    let markFactoryEntered!: () => void;
    const factoryEntered = new Promise<void>((resolve) => { markFactoryEntered = resolve; });
    const factoryGate = new Promise<void>((resolve) => { releaseFactory = resolve; });
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async (opts) => {
      factoryCalls++;
      markFactoryEntered();
      await factoryGate;
      return originalCreateSkillVersions(opts);
    });
    const installations = makeInstallations();

    const pending = [
      installations.installFromDirectory({ sourceDirectory: makeNamedSource('a', 'alpha') }),
      installations.installFromDirectory({ sourceDirectory: makeNamedSource('b', 'beta') }),
    ];
    await factoryEntered;
    await vi.waitFor(() => {
      expect(fs.existsSync(path.join(p.localSkillsDirectory, 'alpha', 'SKILL.md'))).toBe(true);
      expect(fs.existsSync(path.join(p.localSkillsDirectory, 'beta', 'SKILL.md'))).toBe(true);
    });
    releaseFactory();
    const results = await Promise.all(pending);

    expect(factoryCalls).toBe(1);
    expect(results.map((result) => result.name)).toEqual(['alpha', 'beta']);
    expect(results.every((result) => result.targets.every((target) => target.state === 'published'))).toBe(true);
  });

  it('a rejected version resource promise is retryable on the same service', async () => {
    tmpDir = await createTrackedTempDir('skill-install-version-retry-');
    const p = paths();
    const src = makeSource('a', 'v1');
    const injected = Object.assign(new Error('simulated version init failure'), { code: 'EIO' });
    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async (opts) => {
      factoryCalls++;
      if (factoryCalls === 1) throw injected;
      return originalCreateSkillVersions(opts);
    });
    const installations = makeInstallations();

    const failure = await installations.installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('io_failed');
    expect((failure as SkillInstallationError).cause).toBe(injected);
    const interrupted = JSON.parse(fs.readFileSync(p.claimPath, 'utf-8'));
    killHolder(p.claimPath);

    const result = await installations.installFromDirectory({ sourceDirectory: src });
    expect(factoryCalls).toBe(2);
    expect(result.operationId).toBe(interrupted.id);
    expect(result.resumed).toBe(true);
    expect(result.targets.every((target) => target.state === 'published')).toBe(true);
    expect(fs.existsSync(p.claimPath)).toBe(false);
  });

  it('K08 helper binds the actual third-read record, not the earlier preflight record', async () => {
    tmpDir = await createTrackedTempDir('skill-install-k08-');
    const p = paths();
    fs.mkdirSync(p.bobSkills, { recursive: true });
    const claimA = {
      schema_version: 3,
      token: 'tok-a',
      id: 'install-a',
      skillName: 'myskill',
      source: 'dispatch://myskill',
      sourceVersion: '1'.repeat(40),
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      targets: [{ id: 'claw', state: 'pending', preState: 'absent' }],
    };
    const claimB = {
      ...claimA,
      token: 'tok-b',
      id: 'install-b',
      sourceVersion: '2'.repeat(40),
      targets: [{ id: 'claw', state: 'published', preState: 'absent' }],
    };
    writeClaim(p.bobClaim, claimA);
    const bBytes = JSON.stringify(claimB, null, 2);

    const injected = Object.assign(new Error('takeover write fault'), { code: 'EIO' });
    let readHits = 0;
    let writeHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.bobSkills)) {
        const originalRead = real.readSync.bind(real);
        real.readSync = (rel: string) => {
          if (rel === '.myskill.installing') {
            readHits++;
            if (readHits === 3) fs.writeFileSync(p.bobClaim, bBytes);
          }
          return originalRead(rel);
        };
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          if (rel === '.myskill.installing' && JSON.parse(content).holder_observation?.decision === 'takeover') {
            writeHits++;
            throw injected;
          }
          return originalWrite(rel, content);
        };
      }
      return real;
    };

    const failure = await makeInstallations(factory)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(injected);
    expect(readHits).toBe(3);
    expect(writeHits).toBe(1);
    expect(typed.details.operationId).toBe(claimB.id);
    expect(typed.details.sourceVersion).toBe(claimB.sourceVersion);
    expect(typed.details.targets).toMatchObject([{ directory: p.bobTarget, state: 'published' }]);
    expect(fs.readFileSync(p.bobClaim, 'utf-8')).toBe(bBytes);
  });

  it.each([
    ['unsupported', 'unsupported_record'],
    ['foreign-local', 'conflict'],
    ['bad-json', 'unsupported_record'],
    ['read-eio', 'io_failed'],
  ] as const)('K09 helper rejects the actual third-read record (%s)', async (mode, expectedKind) => {
    tmpDir = await createTrackedTempDir('skill-install-k09-');
    const p = paths();
    const src = makeSource('v1');
    const claimA = {
      schema_version: 4,
      token: 'tok-a',
      id: 'install-a',
      skillName: 'myskill',
      source: src,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      targets: [
        { id: 'user', state: 'pending', preState: 'absent' },
        { id: 'dispatch', state: 'pending', preState: 'absent' },
      ],
    };
    const claimB = mode === 'unsupported'
      ? { ...claimA, token: 'tok-b', id: 'install-b', schema_version: 9 }
      : mode === 'foreign-local'
        ? { ...claimA, token: 'tok-b', id: 'install-b', source: path.join(tmpDir, 'other', 'myskill') }
        : claimA;
    writeClaim(p.claimPath, claimA);
    const aBytes = fs.readFileSync(p.claimPath, 'utf-8');
    const bBytes = mode === 'bad-json' ? '{bad json' : mode === 'read-eio' ? aBytes : JSON.stringify(claimB, null, 2);
    const injected = Object.assign(new Error('third read EIO'), { code: 'EIO' });
    let readHits = 0;
    let writeHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.localInstallationDirectory)) {
        const originalRead = real.readSync.bind(real);
        real.readSync = (rel: string) => {
          if (rel === '.myskill.installing') {
            readHits++;
            if (readHits === 3) {
              if (mode === 'read-eio') throw injected;
              fs.writeFileSync(p.claimPath, bBytes);
            }
          }
          return originalRead(rel);
        };
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          if (rel === '.myskill.installing' && JSON.parse(content).holder_observation?.decision === 'takeover') {
            writeHits++;
          }
          return originalWrite(rel, content);
        };
      }
      return real;
    };
    const { audit, events } = makeAudit();
    const failure = await makeInstallations(factory, audit)
      .installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe(expectedKind);
    if (mode === 'read-eio') {
      expect(typed.cause).toBe(injected);
      expect(typed.details.evidence).toContain('.myskill.installing');
    } else if (mode === 'bad-json') {
      expect(typed.cause).toBeInstanceOf(SyntaxError);
      expect(typed.details.evidence).toContain('.myskill.installing');
    }
    expect(typed.details.operationId).toBeUndefined();
    expect(readHits).toBe(3);
    expect(writeHits).toBe(0);
    expect(fs.readFileSync(p.claimPath, 'utf-8')).toBe(bBytes);
    expect(events.some((e) => e[0] === 'skill_install_claim'
      && e.some((c) => String(c).includes('"result":"takeover"')))).toBe(false);
  });
});
