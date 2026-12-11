/**
 * Phase 2304 Step D：安装失败事实保留（真实 NodeFileSystem + 单操作注入）。
 *
 * 每个场景只注入一个操作并核 hit 次数，未注入路径照常真实执行；断言原始
 * cause/result 对象身份、结构化诊断的 stage/attempt/path、磁盘证据与恢复责任。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillInstallations,
  createSkillVersions,
  SkillInstallationError,
} from '../../../src/foundation/skill-system/index.js';
import { SKILL_COMMIT_PROOF, SKILL_PUBLISH_MARKER } from '../../../src/foundation/skill-system/skill-paths.js';
import * as versionService from '../../../src/foundation/skill-system/version-service.js';
import { createAuditWriter, createAuditReader, type AuditRecord, type AuditLog } from '../../../src/foundation/audit/index.js';
import { wrapSkillVersions, withVersions } from '../../helpers/skill-install-versions.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const SKILL_MD = (name: string, desc: string, body: string) =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;
const originalCreateSkillVersions = versionService.createSkillVersions;

describe('phase 2304 Step D: installation failure facts', () => {
  let tmpDir: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  const defaultFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

  function paths() {
    const motionDir = path.join(tmpDir, '.chestnut', 'motion');
    const claimRoot = path.join(tmpDir, '.chestnut', 'skill-install', 'local');
    return {
      motionDir,
      targetParent: path.join(motionDir, 'skills'),
      claimRoot,
      claimPath: path.join(claimRoot, '.myskill.installing'),
      targetAbs: path.join(motionDir, 'skills', 'myskill'),
      poolDir: path.join(motionDir, 'clawspace', 'dispatch-skills'),
      clawspace: path.join(motionDir, 'clawspace'),
    };
  }

  function makeInstallations(factory: (baseDir: string) => FileSystem = defaultFactory) {
    const p = paths();
    return createSkillInstallations({
      fsFactory: factory,
      audit: makeAudit().audit,
      localSkillsDirectory: p.targetParent,
      localInstallationDirectory: p.claimRoot,
      versions: {
        repositoryDir: p.poolDir,
        workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
        stateDir: path.join(p.clawspace, '.dispatch-version-state'),
        routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
      },
    });
  }

  function makeSource(version = 'v1'): string {
    const src = path.join(tmpDir, 'src', 'myskill');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), SKILL_MD('myskill', `desc ${version}`, `# myskill ${version}\n`));
    fs.writeFileSync(path.join(src, 'run.sh'), `echo ${version}\n`);
    return src;
  }

  function killHolder(): void {
    const claim = JSON.parse(fs.readFileSync(paths().claimPath, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(paths().claimPath, JSON.stringify(claim, null, 2));
  }

  const eio = (tag: string): NodeJS.ErrnoException =>
    Object.assign(new Error(`simulated ${tag}`), { code: 'EIO' });

  async function capture(promise: Promise<unknown>): Promise<unknown> {
    return promise.then(() => undefined, (error: unknown) => error);
  }

  it('marker EIO is typed io_failed with the original error and path evidence', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const injected = eio('marker probe EIO');
    let hits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(src)) {
        const originalStat = real.statSync.bind(real);
        real.statSync = (rel: string) => {
          if (rel === SKILL_PUBLISH_MARKER) { hits++; throw injected; }
          return originalStat(rel);
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(injected);
    expect(hits).toBe(1);
    expect(typed.details.evidence).toContain(src);
    expect(fs.existsSync(paths().targetAbs)).toBe(false);
  });

  it('records every source snapshot attempt with distinct causes', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const causes = [eio('copy attempt 1'), eio('copy attempt 2'), eio('copy attempt 3')];
    let listHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(src)) {
        real.list = async () => { throw causes[listHits++]; };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('source_unstable');
    expect(listHits).toBe(causes.length);
    const attempts = typed.details.diagnostics
      .filter((d) => d.stage === 'source_snapshot_copy')
      .map((d) => [d.attempt, d.error]);
    expect(attempts).toEqual([[1, causes[0]], [2, causes[1]], [3, causes[2]]]);
    expect(fs.existsSync(paths().targetAbs)).toBe(false);
  });

  it('does not reuse a residual snapshot when its cleanup fails', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const injected = eio('stale snapshot cleanup');
    let removeHits = 0;
    let listHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(paths().claimRoot)) {
        real.removeDir = async () => { removeHits++; throw injected; };
        real.list = async () => { listHits++; return []; };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(injected);
    expect(removeHits).toBe(1);
    expect(listHits).toBe(0);
    expect(fs.existsSync(paths().claimPath)).toBe(false);
    expect(fs.existsSync(paths().targetAbs)).toBe(false);
  });

  it('treats a target probe EACCES as unknown, not absent', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const injected = Object.assign(new Error('simulated target stat EACCES'), { code: 'EACCES' });
    let statHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(paths().targetParent)) {
        const originalStat = real.stat.bind(real);
        real.stat = async (rel: string) => {
          if (rel === 'myskill') {
            statHits++;
            if (statHits === 1) {
              const absent = Object.assign(new Error('absent'), { code: 'ENOENT' }) as NodeJS.ErrnoException;
              throw absent;
            }
            throw injected;
          }
          return originalStat(rel);
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(injected);
    expect(statHits).toBe(2);
    expect(fs.existsSync(paths().targetAbs)).toBe(false);
    expect(fs.existsSync(paths().claimPath)).toBe(true);
  });

  it('retains publish and restore failures together with evidence paths', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource('v2');
    const p = paths();
    fs.mkdirSync(p.targetAbs, { recursive: true });
    fs.writeFileSync(path.join(p.targetAbs, 'SKILL.md'), '# old version\n');
    const primary = eio('publish rename');
    const rollback = eio('restore previous');
    let moveHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.targetParent)) {
        const originalMove = real.moveDir.bind(real);
        real.moveDir = async (from: string, to: string) => {
          moveHits++;
          if (moveHits === 2) throw primary;
          if (moveHits === 3) throw rollback;
          return originalMove(from, to);
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(primary);
    expect(moveHits).toBe(3);
    const publish = typed.details.diagnostics.find((d) => d.stage === 'publish');
    const restore = typed.details.diagnostics.find((d) => d.stage === 'restore');
    expect(publish?.error).toBe(primary);
    expect(restore?.error).toBe(rollback);
    expect(typed.details.evidence.some((e) => e.includes('.skill-trash-'))).toBe(true);
    expect(typed.details.evidence.some((e) => e.includes('.skill-staging-'))).toBe(true);
    expect(fs.existsSync(p.targetAbs)).toBe(false);
    expect(fs.existsSync(p.claimPath)).toBe(true);
  });

  it('necessary proof delete failure is cleanup_incomplete and keeps claim/proof', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const p = paths();
    const injected = Object.assign(new Error('simulated proof delete EACCES'), { code: 'EACCES' });
    let hits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.targetParent)) {
        const originalDelete = real.deleteSync.bind(real);
        real.deleteSync = (rel: string) => {
          if (rel === `myskill/${SKILL_COMMIT_PROOF}`) { hits++; throw injected; }
          return originalDelete(rel);
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('cleanup_incomplete');
    expect(typed.cause).toBe(injected);
    expect(hits).toBe(1);
    expect(typed.details.targets.every((t) => t.state === 'published')).toBe(true);
    expect(fs.existsSync(p.claimPath)).toBe(true);
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_COMMIT_PROOF))).toBe(true);

    killHolder();
    await makeInstallations().installFromDirectory({ sourceDirectory: src });
    expect(fs.existsSync(p.claimPath)).toBe(false);
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_COMMIT_PROOF))).toBe(false);
  });

  it('necessary proof read failure is cleanup_incomplete with the original cause', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const p = paths();
    const injected = eio('proof read EIO');
    let hits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.targetParent)) {
        const originalRead = real.readSync.bind(real);
        real.readSync = (rel: string) => {
          if (rel === `myskill/${SKILL_COMMIT_PROOF}`) { hits++; throw injected; }
          return originalRead(rel);
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('cleanup_incomplete');
    expect(typed.cause).toBe(injected);
    expect(hits).toBe(1);
    expect(fs.existsSync(p.claimPath)).toBe(true);
  });

  it('marker visible but non-durable stops before any target bytes are linked', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const p = paths();
    const injected = eio('marker durability');
    let hits = 0;
    let recordedResult: AtomicWriteResult | undefined;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.targetParent)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          const result = originalWrite(rel, content);
          if (rel === `myskill/${SKILL_PUBLISH_MARKER}`) {
            hits++;
            recordedResult = { kind: 'committed_platform_limited', error: injected };
            return recordedResult;
          }
          return result;
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('persistence_unconfirmed');
    expect(typed.cause).toBe(injected);
    expect(hits).toBe(1);
    const record = typed.details.diagnostics.find((d) => d.stage === 'record_write');
    expect(record?.error).toBe(recordedResult);
    // marker 已可见（non-durable = 已提交可见、耐久未确认），但 payload 未落位。
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_PUBLISH_MARKER))).toBe(true);
    expect(fs.readdirSync(p.targetAbs)).toEqual([SKILL_PUBLISH_MARKER]);
    expect(typed.details.targets.find((t) => t.directory === p.targetAbs)?.state).toBe('unknown');
    expect(fs.existsSync(p.claimPath)).toBe(true);
  });

  it('proof visible but non-durable never deletes the marker or claims success', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const p = paths();
    const injected = eio('proof durability');
    let hits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.targetParent)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          const result = originalWrite(rel, content);
          if (rel === `myskill/${SKILL_COMMIT_PROOF}`) {
            hits++;
            return { kind: 'committed_durability_unknown', error: injected };
          }
          return result;
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('persistence_unconfirmed');
    expect(typed.cause).toBe(injected);
    expect(hits).toBe(1);
    // 落位字节与 marker/proof 都已可见，但提交点（删 marker）未执行。
    expect(fs.existsSync(path.join(p.targetAbs, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_PUBLISH_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_COMMIT_PROOF))).toBe(true);
    expect(fs.existsSync(p.claimPath)).toBe(true);
  });

  it('non-durable progress record after target commit recovers without rewriting user edits', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const p = paths();
    const injected = eio('published record durability');
    let hits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.claimRoot)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          const result = originalWrite(rel, content);
          if (rel === '.myskill.installing' && content.includes('"state": "published"')) {
            hits++;
            return { kind: 'committed_durability_unknown', error: injected };
          }
          return result;
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('persistence_unconfirmed');
    expect(typed.cause).toBe(injected);
    expect(hits).toBe(1);
    // 目标内容与提交事实已落盘（marker 缺席、proof 在场），记录已可见但耐久未确认。
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_PUBLISH_MARKER))).toBe(false);
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_COMMIT_PROOF))).toBe(true);
    expect(typed.details.targets.find((t) => t.directory === p.targetAbs)?.state).toBe('unknown');
    expect(JSON.parse(fs.readFileSync(p.claimPath, 'utf-8')).targets)
      .toContainEqual({ id: 'user', state: 'published', preState: 'absent' });

    // 用户编辑后恢复：不重写已提交副本，不改变来源版本。
    fs.writeFileSync(path.join(p.targetAbs, 'SKILL.md'), '# user edited\n');
    killHolder();
    const result = await makeInstallations().installFromDirectory({ sourceDirectory: src });
    expect(result.resumed).toBe(true);
    expect(result.sourceVersion).toBeUndefined();
    expect(fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8')).toBe('# user edited\n');
    expect(fs.existsSync(p.claimPath)).toBe(false);
  });

  it('non-durable holder takeover record is surfaced without creating targets', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const p = paths();
    fs.mkdirSync(p.claimRoot, { recursive: true });
    const intent = {
      schema_version: 4,
      token: 'tok-holder',
      id: 'install-holder',
      skillName: 'myskill',
      source: src,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      sourceSnapshot: '.skill-srcsnap-myskill-tok-holder',
      targets: [
        { id: 'user', state: 'pending', preState: 'absent' },
        { id: 'dispatch', state: 'pending', preState: 'absent' },
      ],
    };
    fs.writeFileSync(p.claimPath, JSON.stringify(intent, null, 2));
    const injected = eio('holder record durability');
    let hits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.claimRoot)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string) => {
          const result = originalWrite(rel, content);
          if (rel === '.myskill.installing' && content.includes('holder_observation')) {
            hits++;
            return { kind: 'committed_durability_unknown', error: injected };
          }
          return result;
        };
      }
      return real;
    };

    const failure = await capture(makeInstallations(factory).installFromDirectory({ sourceDirectory: src }));
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('persistence_unconfirmed');
    expect(typed.cause).toBe(injected);
    expect(hits).toBe(1);
    const observed = JSON.parse(fs.readFileSync(p.claimPath, 'utf-8'));
    expect(observed.holder_observation).toMatchObject({ decision: 'takeover' });
    expect(fs.existsSync(p.targetAbs)).toBe(false);
  });

  it('terminal snapshot/claim cleanup warnings are returned without losing published facts', async () => {
    tmpDir = await createTrackedTempDir('skill-install-failure-');
    const src = makeSource();
    const p = paths();
    const snapshotError = eio('terminal snapshot cleanup');
    const claimError = eio('claim release');
    let removeHits = 0;
    let claimDeleteHits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.claimRoot)) {
        const originalRemove = real.removeDir.bind(real);
        real.removeDir = async (rel: string) => {
          removeHits++;
          if (removeHits === 2) throw snapshotError;
          return originalRemove(rel);
        };
        const originalDelete = real.deleteSync.bind(real);
        real.deleteSync = (rel: string) => {
          if (rel === '.myskill.installing') { claimDeleteHits++; throw claimError; }
          return originalDelete(rel);
        };
      }
      return real;
    };

    const result = await makeInstallations(factory).installFromDirectory({ sourceDirectory: src });
    expect(result.targets.every((t) => t.state === 'published')).toBe(true);
    const snapshotDiag = result.diagnostics.find((d) => d.stage === 'snapshot_final_cleanup');
    const claimDiag = result.diagnostics.find((d) => d.stage === 'claim_release');
    expect(snapshotDiag?.error).toBe(snapshotError);
    expect(claimDiag?.error).toBe(claimError);
    expect(claimDeleteHits).toBe(1);
    expect(fs.existsSync(p.claimPath)).toBe(true);
    expect(fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');

    const versions = await createSkillVersions({
      repositoryDir: p.poolDir,
      workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
      stateDir: path.join(p.clawspace, '.dispatch-version-state'),
      routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    expect(await versions.loadPublished('myskill')).toContain('# myskill v1');
  });
});

/* ============================ Phase 2304 Step K ============================ */

type TakeoverWriteFault = 'throw' | 'committed_platform_limited' | 'committed_durability_unknown';
const TAKEOVER_FAULTS: TakeoverWriteFault[] = [
  'throw', 'committed_platform_limited', 'committed_durability_unknown',
];

describe('phase 2304 Step K: takeover retains the original operation facts', () => {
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
      targetParent: path.join(motionDir, 'skills'),
      targetAbs: path.join(motionDir, 'skills', 'myskill'),
      claimRoot: path.join(tmpDir, '.chestnut', 'skill-install', 'local'),
      claimPath: path.join(tmpDir, '.chestnut', 'skill-install', 'local', '.myskill.installing'),
      poolDir: path.join(clawspace, 'dispatch-skills'),
      clawspace,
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
      localSkillsDirectory: p.targetParent,
      localInstallationDirectory: p.claimRoot,
      versions: {
        repositoryDir: p.poolDir,
        workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
        stateDir: path.join(p.clawspace, '.dispatch-version-state'),
        routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
      },
    });
  }

  function makeSource(version = 'v1'): string {
    const src = path.join(tmpDir, 'src', 'myskill');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), SKILL_MD('myskill', `desc ${version}`, `# myskill ${version}\n`));
    fs.writeFileSync(path.join(src, 'run.sh'), `echo ${version}\n`);
    return src;
  }

  function killHolderAt(claimFile: string): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }

  async function poolVersions() {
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

  async function publishPool(version: string): Promise<string> {
    await makeInstallations().installFromDirectory({ sourceDirectory: makeSource(version) });
    return (await poolVersions()).readPublished('myskill').then((r) => r.sourceVersion);
  }

  async function leaveAllPublishedClaim(): Promise<{ intent: Record<string, unknown>; payload: string }> {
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
    return { intent, payload: fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8') };
  }

  function takeoverFault(
    claimRoot: string,
    claimRel: string,
    fault: TakeoverWriteFault,
    injected: Error,
  ) {
    let hits = 0;
    let receipt: AtomicWriteResult | undefined;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(claimRoot)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string): AtomicWriteResult => {
          if (rel === claimRel && JSON.parse(content).holder_observation?.decision === 'takeover') {
            hits++;
            if (fault === 'throw') throw injected;
            originalWrite(rel, content);
            receipt = { kind: fault, error: injected } as AtomicWriteResult;
            return receipt;
          }
          return originalWrite(rel, content);
        };
      }
      return real;
    };
    return { factory, hits: () => hits, receipt: () => receipt };
  }

  it.each([
    ['target', 'throw'],
    ['target', 'committed_platform_limited'],
    ['target', 'committed_durability_unknown'],
    ['claw', 'throw'],
    ['claw', 'committed_platform_limited'],
    ['claw', 'committed_durability_unknown'],
  ] as const)('K01 fixed pool all-published takeover write fault (%s, %s)', async (targetId, fault) => {
    tmpDir = await createTrackedTempDir('skill-install-k01-');
    const p = paths();
    const v1 = await publishPool('v1');
    const { intent, payload } = await leaveAllPublishedClaim();
    expect(intent.sourceVersion).toBe(v1);
    killHolderAt(p.bobClaim);
    for (const name of fs.readdirSync(p.bobSkills).filter((n) => n.startsWith('.skill-srcsnap-'))) {
      fs.rmSync(path.join(p.bobSkills, name), { recursive: true, force: true });
    }
    const before = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    before.targets[0].id = targetId;
    fs.writeFileSync(p.bobClaim, JSON.stringify(before, null, 2));
    const beforeBytes = fs.readFileSync(p.bobClaim, 'utf-8');

    let readHits = 0;
    let exportHits = 0;
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async () => { readHits++; throw new Error('latest must not be read'); },
      exportSkillVersion: async (input) => { exportHits++; return real.exportSkillVersion(input); },
    }));

    const injected = Object.assign(new Error('takeover write fault'), { code: 'EIO' });
    const injection = takeoverFault(p.bobSkills, '.myskill.installing', fault, injected);
    const failure = await makeInstallations(injection.factory)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe(fault === 'throw' ? 'io_failed' : 'persistence_unconfirmed');
    expect(typed.cause).toBe(injected);
    expect(injection.hits()).toBe(1);
    expect(typed.details.operationId).toBe(before.id);
    expect(typed.details.sourceVersion).toBe(v1);
    expect(typed.details.targets).toMatchObject([{ directory: p.bobTarget, state: 'published' }]);
    if (fault !== 'throw') {
      expect(typed.details.diagnostics.some((d) =>
        d.stage === 'record_write' && d.error === injection.receipt())).toBe(true);
    }
    expect(readHits).toBe(0);
    expect(exportHits).toBe(0);
    expect(fs.existsSync(p.bobClaim)).toBe(true);
    expect(fs.existsSync(path.join(p.bobTarget, SKILL_COMMIT_PROOF))).toBe(true);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toBe(payload);
    if (fault === 'throw') {
      expect(fs.readFileSync(p.bobClaim, 'utf-8')).toBe(beforeBytes);
    } else {
      const observed = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
      expect(observed.id).toBe(before.id);
      expect(observed.sourceVersion).toBe(v1);
      expect(observed.targets[0].state).toBe('published');
    }
  });

  it.each(TAKEOVER_FAULTS)('K02 local partial publish takeover write fault (%s)', async (fault) => {
    tmpDir = await createTrackedTempDir('skill-install-k02-');
    const p = paths();
    const src = makeSource('v1');
    const crash = new Error('simulated dispatch crash');
    const crashSpy = wrapSkillVersions((real) => withVersions(real, {
      importSkill: async () => { throw crash; },
    }));
    const first = await makeInstallations().installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    crashSpy.mockRestore();
    expect(first).toBeInstanceOf(SkillInstallationError);
    const before = JSON.parse(fs.readFileSync(p.claimPath, 'utf-8'));
    expect(before.targets).toEqual([
      { id: 'user', state: 'published', preState: 'absent' },
      { id: 'dispatch', state: 'publishing' },
    ]);
    const userPayload = fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8');
    killHolderAt(p.claimPath);

    const injected = Object.assign(new Error('takeover write fault'), { code: 'EIO' });
    const injection = takeoverFault(p.claimRoot, '.myskill.installing', fault, injected);
    const failure = await makeInstallations(injection.factory)
      .installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe(fault === 'throw' ? 'io_failed' : 'persistence_unconfirmed');
    expect(typed.cause).toBe(injected);
    expect(injection.hits()).toBe(1);
    expect(typed.details.operationId).toBe(before.id);
    expect(typed.details.sourceVersion).toBeUndefined();
    expect(typed.details.targets).toMatchObject([
      { directory: p.targetAbs, state: 'published' },
      { directory: path.join(p.poolDir, 'myskill'), state: 'unknown' },
    ]);
    if (fault !== 'throw') {
      expect(typed.details.diagnostics.some((d) =>
        d.stage === 'record_write' && d.error === injection.receipt())).toBe(true);
    }
    expect(fs.existsSync(p.claimPath)).toBe(true);
    expect(fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8')).toBe(userPayload);
  });

  it('local pool initialization failure preserves partial delivery and retries the same operation', async () => {
    tmpDir = await createTrackedTempDir('skill-install-init-partial-');
    const p = paths();
    const src = makeSource('v1');
    const injected = Object.assign(new Error('version pool init EIO'), { code: 'EIO' });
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
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(injected);
    expect(typed.details.evidence).toContain(p.claimPath);
    expect(typed.details.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'version_resources_init', error: injected }),
    ]));
    const interrupted = JSON.parse(fs.readFileSync(p.claimPath, 'utf-8'));
    expect(typed.details.operationId).toBe(interrupted.id);
    expect(typed.details.targets).toMatchObject([
      { directory: p.targetAbs, state: 'published' },
      { directory: path.join(p.poolDir, 'myskill'), state: 'pending' },
    ]);
    expect(interrupted.targets).toEqual([
      { id: 'user', state: 'published', preState: 'absent' },
      { id: 'dispatch', state: 'pending' },
    ]);

    fs.writeFileSync(path.join(p.targetAbs, 'SKILL.md'), '# user edited after partial install\n');
    killHolderAt(p.claimPath);
    const result = await installations.installFromDirectory({ sourceDirectory: src });
    expect(factoryCalls).toBe(2);
    expect(result.operationId).toBe(interrupted.id);
    expect(fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8'))
      .toBe('# user edited after partial install\n');
    expect(await (await poolVersions()).loadPublished('myskill')).toContain('# myskill v1');
  });

  it('fixed-source initialization failure preserves the recorded version without a latest query', async () => {
    tmpDir = await createTrackedTempDir('skill-install-init-fixed-');
    const p = paths();
    const v1 = await publishPool('v1');
    fs.mkdirSync(p.bobSkills, { recursive: true });
    const intent = {
      schema_version: 3,
      token: 'tok-fixed-init',
      id: 'install-fixed-init',
      skillName: 'myskill',
      source: 'dispatch://myskill',
      sourceVersion: v1,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      sourceSnapshot: '.skill-srcsnap-myskill-missing',
      targets: [{ id: 'claw', state: 'pending', preState: 'absent' }],
    };
    fs.writeFileSync(p.bobClaim, JSON.stringify(intent, null, 2));
    const injected = Object.assign(new Error('fixed source init EIO'), { code: 'EIO' });
    let factoryCalls = 0;
    vi.spyOn(versionService, 'createSkillVersions').mockImplementation(async () => {
      factoryCalls++;
      throw injected;
    });

    const failure = await makeInstallations().installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(injected);
    expect(typed.details.operationId).toBe(intent.id);
    expect(typed.details.sourceVersion).toBe(v1);
    expect(factoryCalls).toBe(1);
    const retained = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    expect(retained.id).toBe(intent.id);
    expect(retained.sourceVersion).toBe(v1);
    expect(retained.manifest).toEqual([]);
    expect(fs.existsSync(p.bobTarget)).toBe(false);
  });

  it.each(TAKEOVER_FAULTS)('K07a recovery after takeover fault (%s) keeps original id/version and user edit', async (fault) => {
    tmpDir = await createTrackedTempDir('skill-install-k07a-');
    const p = paths();
    const v1 = await publishPool('v1');
    const { intent, payload } = await leaveAllPublishedClaim();
    killHolderAt(p.bobClaim);
    for (const name of fs.readdirSync(p.bobSkills).filter((n) => n.startsWith('.skill-srcsnap-'))) {
      fs.rmSync(path.join(p.bobSkills, name), { recursive: true, force: true });
    }
    let readHits = 0;
    let exportHits = 0;
    wrapSkillVersions((real) => withVersions(real, {
      readPublished: async () => { readHits++; throw new Error('latest must not be read'); },
      exportSkillVersion: async (input) => { exportHits++; return real.exportSkillVersion(input); },
    }));
    const audit = createAuditWriter(new NodeFileSystem({ baseDir: tmpDir }), 'audit.tsv');
    const injected = Object.assign(new Error('K07a takeover write fault'), { code: 'EIO' });
    const injection = takeoverFault(p.bobSkills, '.myskill.installing', fault, injected);
    const failure = await makeInstallations(injection.factory, audit)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(injection.hits()).toBe(1);
    expect(typed.kind).toBe(fault === 'throw' ? 'io_failed' : 'persistence_unconfirmed');
    expect(typed.cause).toBe(injected);
    expect(typed.details.operationId).toBe(intent.id);
    expect(typed.details.sourceVersion).toBe(v1);
    expect(typed.details.targets).toMatchObject([{ directory: p.bobTarget, state: 'published' }]);
    if (fault !== 'throw') {
      expect(typed.details.diagnostics.some((d) =>
        d.stage === 'record_write' && d.error === injection.receipt())).toBe(true);
    }
    // Read the actual post-fault record. Never restore the earlier `intent` fixture.
    const afterFault = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    expect(afterFault.id).toBe(intent.id);
    expect(afterFault.sourceVersion).toBe(v1);
    expect(afterFault.targets).toMatchObject([{ state: 'published' }]);
    expect(fs.existsSync(path.join(p.bobTarget, SKILL_COMMIT_PROOF))).toBe(true);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toBe(payload);
    // Existing helper changes only holder fields in that actual record.
    killHolderAt(p.bobClaim);
    const userEdit = '# user edited pool copy\n';
    fs.writeFileSync(path.join(p.bobTarget, 'SKILL.md'), userEdit);
    const result = await makeInstallations(defaultFactory, audit)
      .installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    expect(result.operationId).toBe(intent.id);
    expect(result.sourceVersion).toBe(v1);
    expect(result.targets).toMatchObject([{ directory: p.bobTarget, state: 'published' }]);
    expect(readHits).toBe(0);
    expect(exportHits).toBe(0);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toBe(userEdit);
    expect(fs.existsSync(p.bobClaim)).toBe(false);
    expect(fs.existsSync(path.join(p.bobTarget, SKILL_COMMIT_PROOF))).toBe(false);
    const reader = createAuditReader(new NodeFileSystem({ baseDir: tmpDir }), 'audit.tsv');
    const rows: AuditRecord[] = [];
    for await (const row of reader.read()) rows.push(row);
    reader.close();
    const operationColumn = `operation_id=${intent.id}`;
    const failed = rows.filter((row) => row.type === 'skill_install_failed');
    const completed = rows.filter((row) => row.type === 'skill_install_completed');
    const takeovers = rows.filter((row) => row.type === 'skill_install_claim'
      && JSON.parse(row.cols.find((c) => c.startsWith('payload='))!.slice('payload='.length)).result === 'takeover');
    expect(failed).toHaveLength(1);
    expect(completed).toHaveLength(1);
    expect(takeovers).toHaveLength(1);
    for (const row of [failed[0], completed[0], takeovers[0]]) expect(row.cols).toContain(operationColumn);
    const failedRequest = failed[0].cols.find((c) => c.startsWith('request_id='));
    const completedRequest = completed[0].cols.find((c) => c.startsWith('request_id='));
    expect(failedRequest).toEqual(expect.any(String));
    expect(completedRequest).toEqual(expect.any(String));
    expect(completedRequest).not.toBe(failedRequest);
    expect(takeovers[0].cols).toContain(completedRequest);
    const completedPayload = JSON.parse(completed[0].cols.find((c) => c.startsWith('payload='))!.slice('payload='.length));
    expect(completedPayload.targets).toMatchObject([{ directory: p.bobTarget, state: 'published' }]);
  });

  it('K07b local partial recovery after fault keeps the delivered user edit', async () => {
    tmpDir = await createTrackedTempDir('skill-install-k07b-');
    const p = paths();
    const src = makeSource('v1');
    const crash = new Error('simulated dispatch crash');
    const crashSpy = wrapSkillVersions((real) => withVersions(real, {
      importSkill: async () => { throw crash; },
    }));
    await expect(makeInstallations().installFromDirectory({ sourceDirectory: src })).rejects.toThrow(/simulated dispatch crash/);
    crashSpy.mockRestore();
    const before = JSON.parse(fs.readFileSync(p.claimPath, 'utf-8'));
    killHolderAt(p.claimPath);
    const injected = Object.assign(new Error('takeover write fault'), { code: 'EIO' });
    const injection = takeoverFault(p.claimRoot, '.myskill.installing', 'committed_durability_unknown', injected);
    await expect(makeInstallations(injection.factory).installFromDirectory({ sourceDirectory: src }))
      .rejects.toThrow();
    killHolderAt(p.claimPath);
    fs.writeFileSync(path.join(p.targetAbs, 'SKILL.md'), '# user edited local copy\n');

    const result = await makeInstallations().installFromDirectory({ sourceDirectory: src });
    expect(result.operationId).toBe(before.id);
    expect(result.sourceVersion).toBeUndefined();
    expect(fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8')).toBe('# user edited local copy\n');
    expect(fs.existsSync(p.claimPath)).toBe(false);
    expect(await (await poolVersions()).loadPublished('myskill')).toContain('# myskill v1');
  });
});
