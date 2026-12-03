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
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import {
  createSkillInstallations,
  createSkillVersions,
  SkillInstallationError,
} from '../../../src/foundation/skill-system/index.js';
import { SKILL_COMMIT_PROOF, SKILL_PUBLISH_MARKER } from '../../../src/foundation/skill-system/skill-paths.js';
import { makeAudit } from '../../helpers/audit.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const SKILL_MD = (name: string, desc: string, body: string) =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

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
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    expect(await versions.loadPublished('myskill')).toContain('# myskill v1');
  });
});
