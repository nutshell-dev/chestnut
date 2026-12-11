/**
 * Phase 2304 Step F：安装业务审计归 SkillSystem。
 *
 * 用真实 AuditWriter 落临时磁盘并按 TSV 读取事件，与 CLI/owner 结果、registry、
 * 版本服务读取及 claim 状态交叉核验；不用 mock 调用次数冒充审计落盘。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { captureCurrentProcessRef } from '../../../src/foundation/process-exec/index.js';
import { createAuditWriter, type AuditLog } from '../../../src/foundation/audit/index.js';
import { skillInstallUserCommand, skillInstallClawCommand } from '../../../src/cli/commands/skill.js';
import { CliError } from '../../../src/cli/errors.js';
import {
  createSkillInstallations,
  createSkillVersions,
  SkillInstallationError,
  SkillSystem,
} from '../../../src/foundation/skill-system/index.js';
import { SKILL_COMMIT_PROOF } from '../../../src/foundation/skill-system/skill-paths.js';
import * as versionService from '../../../src/foundation/skill-system/version-service.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';
import { makeAudit } from '../../helpers/audit.js';
import { wrapSkillVersions, withVersions } from '../../helpers/skill-install-versions.js';
import { createTrackedTempDir, cleanupTempDir } from '../../utils/temp.js';

const SKILL_MD = (name: string, desc: string, body: string) =>
  `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`;

interface AuditRow {
  type: string;
  cols: string[];
  requestId?: string;
  operationId?: string;
  payload: string;
}

function readAuditRows(file: string): AuditRow[] {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf-8').split('\n').filter((line) => line !== '').map((line) => {
    const cols = line.split('\t');
    const type = cols[2] ?? '';
    const rest = cols.slice(3);
    const value = (key: string): string | undefined => {
      const hit = rest.find((c) => c.startsWith(`${key}=`));
      return hit?.slice(key.length + 1);
    };
    return {
      type,
      cols: rest,
      requestId: value('request_id'),
      operationId: value('operation_id'),
      payload: rest.find((c) => c.startsWith('payload='))?.slice('payload='.length) ?? '',
    };
  });
}

function manifestHashOf(dirAbs: string): string {
  const out: { path: string; size: number; sha256: string }[] = [];
  const walk = (rel: string): void => {
    for (const name of fs.readdirSync(path.join(dirAbs, rel))) {
      const r = rel === '' ? name : `${rel}/${name}`;
      const st = fs.statSync(path.join(dirAbs, r));
      if (st.isDirectory()) { walk(r); continue; }
      if (r === SKILL_COMMIT_PROOF) continue;
      const content = fs.readFileSync(path.join(dirAbs, r));
      out.push({ path: r, size: content.length, sha256: sha256Hex(content.toString('utf-8')) });
    }
  };
  walk('');
  return sha256Hex(JSON.stringify(out.sort((a, b) => a.path.localeCompare(b.path))));
}

describe('phase 2304 Step F: installation owner audit', () => {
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
      targetAbs: path.join(motionDir, 'skills', 'myskill'),
      claimRoot,
      claimPath: path.join(claimRoot, '.myskill.installing'),
      poolDir: path.join(motionDir, 'clawspace', 'dispatch-skills'),
      clawspace: path.join(motionDir, 'clawspace'),
      auditFile: path.join(tmpDir, 'audit.tsv'),
    };
  }

  function makeAuditSink(): AuditLog {
    return createAuditWriter(new NodeFileSystem({ baseDir: tmpDir }), 'audit.tsv');
  }

  function makeInstallations(
    factory: (baseDir: string) => FileSystem = defaultFactory,
    audit: AuditLog = makeAuditSink(),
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

  function killHolder(): void {
    const claim = JSON.parse(fs.readFileSync(paths().claimPath, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(paths().claimPath, JSON.stringify(claim, null, 2));
  }

  it('records the install decision chain and matches real readers', async () => {
    tmpDir = await createTrackedTempDir('skill-install-audit-');
    const src = makeSource();
    const p = paths();
    const result = await makeInstallations().installFromDirectory({ sourceDirectory: src });
    const rows = readAuditRows(p.auditFile);
    const types = rows.map((r) => r.type);
    for (const type of [
      'skill_install_requested',
      'skill_install_claim',
      'skill_install_source_fixed',
      'skill_install_target',
      'skill_install_cleanup',
      'skill_install_completed',
    ]) {
      expect(types).toContain(type);
    }
    const completed = rows.find((r) => r.type === 'skill_install_completed');
    expect(completed?.payload).toContain('"operation_id":"' + result.operationId + '"');
    expect(completed?.payload).toContain('"source_version":null');
    const installRows = rows.filter((r) => r.type.startsWith('skill_install_'));
    const requestIds = new Set(installRows.map((r) => r.requestId));
    expect(requestIds.size).toBe(1);
    expect(installRows.filter((r) => r.type !== 'skill_install_requested')
      .every((r) => r.operationId === result.operationId)).toBe(true);

    const sourceFixed = rows.find((r) => r.type === 'skill_install_source_fixed');
    expect(sourceFixed?.payload).toContain('"manifest_hash":"' + manifestHashOf(p.targetAbs) + '"');
    const targetCommits = rows.filter((r) => r.type === 'skill_install_target' && r.payload.includes('"result":"published"'));
    expect(targetCommits).toHaveLength(2);
    expect(rows.some((r) => r.type === 'skill_install_failed')).toBe(false);

    expect(result.targets.every((t) => t.state === 'published')).toBe(true);
    expect(fs.existsSync(p.claimPath)).toBe(false);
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
    const registry = new SkillSystem(new NodeFileSystem({ baseDir: p.motionDir }), 'skills', makeAudit().audit);
    await registry.ensureLoaded();
    expect(registry.formatForContext()).toContain('desc v1');
  });

  it('keeps operation_id stable across retry while request_id changes', async () => {
    tmpDir = await createTrackedTempDir('skill-install-audit-');
    const src = makeSource();
    const p = paths();
    const crash = new Error('simulated dispatch crash');
    const spy = wrapSkillVersions((real) => withVersions(real, {
      importSkill: async () => { throw crash; },
    }));
    const firstFailure = await makeInstallations().installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    spy.mockRestore();
    expect(firstFailure).toBeInstanceOf(SkillInstallationError);
    const firstRows = readAuditRows(p.auditFile);
    const firstFailed = firstRows.find((r) => r.type === 'skill_install_failed');
    expect(firstFailed?.payload).toContain('"kind":"io_failed"');
    const operationId = firstRows.find((r) => r.type === 'skill_install_claim')?.operationId;
    expect(operationId).toBeDefined();
    const firstRequest = firstFailed?.requestId;

    killHolder();
    const result = await makeInstallations().installFromDirectory({ sourceDirectory: src });
    expect(result.operationId).toBe(operationId);
    const rows = readAuditRows(p.auditFile);
    const completed = rows.find((r) => r.type === 'skill_install_completed');
    expect(completed?.requestId).not.toBe(firstRequest);
    expect(completed?.operationId).toBe(operationId);
    expect(fs.existsSync(p.claimPath)).toBe(false);
  });

  it('proof cleanup failure emits no completed event and keeps claim/proof', async () => {
    tmpDir = await createTrackedTempDir('skill-install-audit-');
    const src = makeSource();
    const p = paths();
    const injected = Object.assign(new Error('proof delete EACCES'), { code: 'EACCES' });
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(p.targetParent)) {
        const originalDelete = real.deleteSync.bind(real);
        real.deleteSync = (rel: string) => {
          if (rel === `myskill/${SKILL_COMMIT_PROOF}`) throw injected;
          return originalDelete(rel);
        };
      }
      return real;
    };

    const failure = await makeInstallations(factory).installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    expect((failure as SkillInstallationError).kind).toBe('cleanup_incomplete');
    const rows = readAuditRows(p.auditFile);
    expect(rows.some((r) => r.type === 'skill_install_completed')).toBe(false);
    const failed = rows.find((r) => r.type === 'skill_install_failed');
    expect(failed?.payload).toContain('"kind":"cleanup_incomplete"');
    expect(failed?.payload).toContain('"state":"published"');
    expect(rows.some((r) => r.type === 'skill_install_cleanup' && r.payload.includes('"result":"failed"'))).toBe(true);
    expect(fs.existsSync(p.claimPath)).toBe(true);
    expect(fs.existsSync(path.join(p.targetAbs, SKILL_COMMIT_PROOF))).toBe(true);
  });

  it('terminal snapshot/claim cleanup warnings appear in result and events', async () => {
    tmpDir = await createTrackedTempDir('skill-install-audit-');
    const src = makeSource();
    const p = paths();
    const snapshotError = Object.assign(new Error('snapshot cleanup EIO'), { code: 'EIO' });
    const claimError = Object.assign(new Error('claim release EIO'), { code: 'EIO' });
    let removeHits = 0;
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
          if (rel === '.myskill.installing') throw claimError;
          return originalDelete(rel);
        };
      }
      return real;
    };

    const result = await makeInstallations(factory).installFromDirectory({ sourceDirectory: src });
    expect(result.targets.every((t) => t.state === 'published')).toBe(true);
    expect(result.diagnostics.find((d) => d.stage === 'snapshot_final_cleanup')?.error).toBe(snapshotError);
    expect(result.diagnostics.find((d) => d.stage === 'claim_release')?.error).toBe(claimError);
    expect(result.diagnostics.every((d) => d.stage !== 'audit_emit')).toBe(true);
    const rows = readAuditRows(p.auditFile);
    const completed = rows.find((r) => r.type === 'skill_install_completed');
    expect(completed).toBeDefined();
    expect(completed?.payload).toContain('"snapshot_final_cleanup"');
    expect(completed?.payload).toContain('"claim_release"');
    const finalCleanup = rows.filter((r) => r.type === 'skill_install_cleanup' && r.payload.includes('"kind":"final"'));
    expect(finalCleanup.some((r) => r.payload.includes('"result":"failed"'))).toBe(true);
    expect(fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
  });

  it('audit sink failure never replaces the primary cause and never rolls back published targets', async () => {
    tmpDir = await createTrackedTempDir('skill-install-audit-');
    const src = makeSource();
    const realAudit = makeAuditSink();
    const auditError = new Error('simulated audit sink failure');
    const failingAudit = Object.assign(Object.create(realAudit) as AuditLog, {
      write: (type: string, ...cols: (string | number)[]) => {
        if (type.startsWith('skill_install_')) throw auditError;
        return realAudit.write(type, ...cols);
      },
    });

    const crash = new Error('simulated dispatch crash with audit failure');
    const spy = wrapSkillVersions((real) => withVersions(real, {
      importSkill: async () => { throw crash; },
    }));
    const failure = await makeInstallations(defaultFactory, failingAudit)
      .installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    spy.mockRestore();

    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(crash);
    expect(typed.details.diagnostics.some((d) => d.stage === 'audit_emit' && d.error === auditError)).toBe(true);
    expect(typed.details.targets.find((t) => t.directory === paths().targetAbs)?.state).toBe('published');

    killHolder();
    const success = await makeInstallations(defaultFactory, failingAudit)
      .installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(success).toBeInstanceOf(SkillInstallationError);
    expect((success as SkillInstallationError).kind).toBe('io_failed');
    expect((success as SkillInstallationError).details.targets.every((t) => t.state === 'published')).toBe(true);
    // 审计失败不撤销已提交事实，两个真实读者仍可消费。
    expect(fs.readFileSync(path.join(paths().targetAbs, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
    const versions = await createSkillVersions({
      repositoryDir: paths().poolDir,
      workspaceParent: path.join(paths().clawspace, '.dispatch-workspaces'),
      stateDir: path.join(paths().clawspace, '.dispatch-version-state'),
      routingDir: path.join(paths().clawspace, '.dispatch-pool-routing'),
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    expect(await versions.loadPublished('myskill')).toContain('# myskill v1');
  });

  it('version initialization plus audit failure preserves the primary cause and all known targets', async () => {
    tmpDir = await createTrackedTempDir('skill-install-init-audit-');
    const src = makeSource();
    const p = paths();
    const realAudit = makeAuditSink();
    const auditError = new Error('simulated audit failure during version init');
    const failingAudit = Object.assign(Object.create(realAudit) as AuditLog, {
      write: (type: string, ...cols: (string | number)[]) => {
        if (type.startsWith('skill_install_')) throw auditError;
        return realAudit.write(type, ...cols);
      },
    });
    const injected = Object.assign(new Error('version resources init EIO'), { code: 'EIO' });
    vi.spyOn(versionService, 'createSkillVersions').mockRejectedValue(injected);

    const failure = await makeInstallations(defaultFactory, failingAudit)
      .installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(injected);
    expect(typed.details.operationId).toBeDefined();
    expect(typed.details.targets).toMatchObject([
      { directory: p.targetAbs, state: 'published' },
      { directory: path.join(p.poolDir, 'myskill'), state: 'pending' },
    ]);
    expect(typed.details.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'version_resources_init', error: injected }),
      expect.objectContaining({ stage: 'audit_emit', error: auditError }),
    ]));
    expect(fs.readFileSync(path.join(p.targetAbs, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
    expect(fs.existsSync(p.claimPath)).toBe(true);
  });
});

/* ============================ Phase 2304 Step I ============================ */

describe('phase 2304 Step I: completion audit failure preserves operation facts', () => {
  let tmpDir: string;
  let savedRoot: string | undefined;
  let logSpy: ReturnType<typeof vi.spyOn>;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (savedRoot === undefined) delete process.env.CHESTNUT_ROOT;
    else process.env.CHESTNUT_ROOT = savedRoot;
    await cleanupTempDir(tmpDir);
  });

  const defaultFactory = (baseDir: string): FileSystem => new NodeFileSystem({ baseDir });

  function paths() {
    const motionDir = path.join(tmpDir, '.chestnut', 'motion');
    const clawspace = path.join(motionDir, 'clawspace');
    return {
      motionDir,
      targetParent: path.join(motionDir, 'skills'),
      poolDir: path.join(clawspace, 'dispatch-skills'),
      clawspace,
      auditFile: path.join(tmpDir, 'audit.tsv'),
      bobDir: path.join(tmpDir, '.chestnut', 'claws', 'bob'),
      bobSkills: path.join(tmpDir, '.chestnut', 'claws', 'bob', 'skills'),
      bobTarget: path.join(tmpDir, '.chestnut', 'claws', 'bob', 'skills', 'myskill'),
      bobClaim: path.join(tmpDir, '.chestnut', 'claws', 'bob', 'skills', '.myskill.installing'),
      claimPath: path.join(tmpDir, '.chestnut', 'skill-install', 'local', '.myskill.installing'),
    };
  }

  function makeAuditSink(): AuditLog {
    return createAuditWriter(new NodeFileSystem({ baseDir: tmpDir }), 'audit.tsv');
  }

  function makeInstallations(audit: AuditLog = makeAuditSink()) {
    const p = paths();
    return createSkillInstallations({
      fsFactory: defaultFactory,
      audit,
      localSkillsDirectory: p.targetParent,
      localInstallationDirectory: path.join(tmpDir, '.chestnut', 'skill-install', 'local'),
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

  async function readPool(): Promise<string> {
    const p = paths();
    const versions = await createSkillVersions({
      repositoryDir: p.poolDir,
      workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
      stateDir: path.join(p.clawspace, '.dispatch-version-state'),
      routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    return versions.loadPublished('myskill');
  }

  function selectiveAudit(
    real: AuditLog,
    failFor: (type: string, hit: number) => unknown | undefined,
  ) {
    const counts = new Map<string, number>();
    const audit = Object.assign(Object.create(real) as AuditLog, {
      write: (type: string, ...cols: (string | number)[]) => {
        const hit = (counts.get(type) ?? 0) + 1;
        counts.set(type, hit);
        const failure = failFor(type, hit);
        if (failure !== undefined) throw failure;
        return real.write(type, ...cols);
      },
    });
    return { audit, counts };
  }

  function setupCli(): void {
    savedRoot = process.env.CHESTNUT_ROOT;
    process.env.CHESTNUT_ROOT = tmpDir;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  function ownerErrorOf(failure: unknown): SkillInstallationError {
    expect(failure).toBeInstanceOf(CliError);
    const owner = (failure as CliError).cause;
    expect(owner).toBeInstanceOf(SkillInstallationError);
    return owner as SkillInstallationError;
  }

  it('I01 local: only completed fails; identity/diagnostics/targets survive and no CLI success', async () => {
    tmpDir = await createTrackedTempDir('skill-install-i01-local-');
    setupCli();
    const p = paths();
    const errorA = new Error('simulated completed audit failure');
    const { audit, counts } = selectiveAudit(makeAuditSink(), (type) =>
      type === 'skill_install_completed' ? errorA : undefined);
    const src = makeSource();

    const failure = await skillInstallUserCommand({ fsFactory: defaultFactory }, src, { audit })
      .then(() => undefined, (error: unknown) => error);
    const typed = ownerErrorOf(failure);
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(errorA);
    const rows = readAuditRows(p.auditFile);
    const claimRow = rows.find((r) => r.type === 'skill_install_claim' && r.payload.includes('"result":"acquired"'));
    expect(claimRow?.operationId).toBeDefined();
    expect(typed.details.operationId).toBe(claimRow?.operationId);
    expect(typed.details.sourceVersion).toBeUndefined();
    expect(typed.details.targets.every((t) => t.state === 'published')).toBe(true);
    expect(typed.details.evidence).toEqual(expect.arrayContaining(typed.details.targets.map((t) => t.directory)));
    const recordFailure = typed.details.diagnostics.find((d) => d.stage === 'audit_emit');
    expect(recordFailure?.path).toBe('skill_install_completed');
    expect(recordFailure?.error).toBe(errorA);
    expect(counts.get('skill_install_completed')).toBe(1);
    const failedRow = rows.find((r) => r.type === 'skill_install_failed');
    expect(failedRow?.operationId).toBe(claimRow?.operationId);
    expect(rows.some((r) => r.type === 'cli_skill_install')).toBe(false);
    expect(logSpy).not.toHaveBeenCalled();

    const registry = new SkillSystem(new NodeFileSystem({ baseDir: p.motionDir }), 'skills', makeAudit().audit);
    await registry.ensureLoaded();
    expect(registry.formatForContext()).toContain('myskill');
    expect(await readPool()).toContain('# myskill v1');
  });

  it('I01 pool: fixed sourceVersion is preserved with the operation id and no CLI success', async () => {
    tmpDir = await createTrackedTempDir('skill-install-i01-pool-');
    setupCli();
    const p = paths();
    await skillInstallUserCommand({ fsFactory: defaultFactory }, makeSource());
    const versions = await createSkillVersions({
      repositoryDir: p.poolDir,
      workspaceParent: path.join(p.clawspace, '.dispatch-workspaces'),
      stateDir: path.join(p.clawspace, '.dispatch-version-state'),
      routingDir: path.join(p.clawspace, '.dispatch-pool-routing'),
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    const v1 = (await versions.readPublished('myskill')).sourceVersion;
    fs.mkdirSync(p.bobDir, { recursive: true });
    logSpy.mockClear();

    const errorA = new Error('simulated pool completed audit failure');
    const { audit } = selectiveAudit(makeAuditSink(), (type) =>
      type === 'skill_install_completed' ? errorA : undefined);
    const failure = await skillInstallClawCommand({ fsFactory: defaultFactory }, 'bob', 'myskill', { audit })
      .then(() => undefined, (error: unknown) => error);
    const typed = ownerErrorOf(failure);
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(errorA);
    const rows = readAuditRows(p.auditFile);
    const claimRow = rows.find((r) => r.type === 'skill_install_claim' && r.payload.includes('"result":"acquired"'));
    expect(typed.details.operationId).toBe(claimRow?.operationId);
    expect(typed.details.sourceVersion).toBe(v1);
    expect(typed.details.targets.every((t) => t.state === 'published')).toBe(true);
    expect(typed.details.diagnostics.find((d) => d.stage === 'audit_emit')?.error).toBe(errorA);
    expect(rows.find((r) => r.type === 'skill_install_failed')?.operationId).toBe(claimRow?.operationId);
    expect(rows.some((r) => r.type === 'cli_skill_install')).toBe(false);
    expect(logSpy).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
    expect(await readPool()).toContain('# myskill v1');
  });

  it('I02 completed and failed both throw: diagnostics keep A then B, cause stays A', async () => {
    tmpDir = await createTrackedTempDir('skill-install-i02-');
    const errorA = new Error('completed audit failure A');
    const errorB = new Error('failed audit failure B');
    const { audit, counts } = selectiveAudit(makeAuditSink(), (type) => {
      if (type === 'skill_install_completed') return errorA;
      if (type === 'skill_install_failed') return errorB;
      return undefined;
    });
    const failure = await makeInstallations(audit).installFromDirectory({ sourceDirectory: makeSource() })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(errorA);
    expect(counts.get('skill_install_completed')).toBe(1);
    expect(counts.get('skill_install_failed')).toBe(1);
    const auditRecords = typed.details.diagnostics.filter((d) => d.stage === 'audit_emit');
    expect(auditRecords.map((d) => [d.path, d.error])).toEqual([
      ['skill_install_completed', errorA],
      ['skill_install_failed', errorB],
    ]);
    expect(typed.details.targets.every((t) => t.state === 'published')).toBe(true);
    const rows = readAuditRows(paths().auditFile);
    expect(rows.find((r) => r.type === 'skill_install_claim')?.operationId).toBe(typed.details.operationId);
  });

  it('I03 a prior install event failure skips COMPLETED and is delivered with the original identity', async () => {
    tmpDir = await createTrackedTempDir('skill-install-i03-');
    const errorA = new Error('claim audit failure');
    const { audit, counts } = selectiveAudit(makeAuditSink(), (type, hit) =>
      type === 'skill_install_claim' && hit === 1 ? errorA : undefined);
    const failure = await makeInstallations(audit).installFromDirectory({ sourceDirectory: makeSource() })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.cause).toBe(errorA);
    expect(counts.get('skill_install_completed') ?? 0).toBe(0);
    expect(counts.get('skill_install_failed')).toBe(1);
    expect(typed.details.diagnostics.some((d) => d.stage === 'audit_emit' && d.path === 'skill_install_claim' && d.error === errorA)).toBe(true);
    const rows = readAuditRows(paths().auditFile);
    const fixedRow = rows.find((r) => r.type === 'skill_install_source_fixed');
    expect(fixedRow?.operationId).toBe(typed.details.operationId);
    expect(rows.find((r) => r.type === 'skill_install_failed')?.operationId).toBe(typed.details.operationId);
    expect(rows.some((r) => r.type === 'skill_install_completed')).toBe(false);
    expect(typed.details.targets.every((t) => t.state === 'published')).toBe(true);
  });


  function killHolderAt(claimFile: string): void {
    const claim = JSON.parse(fs.readFileSync(claimFile, 'utf-8'));
    claim.pid = 99999;
    delete claim.holder;
    delete claim.holder_observation;
    delete claim.process_start_time;
    fs.writeFileSync(claimFile, JSON.stringify(claim, null, 2));
  }

  function takeoverWriteFault(claimRoot: string, claimRel: string, injected: Error) {
    let hits = 0;
    const factory = (baseDir: string): FileSystem => {
      const real = new NodeFileSystem({ baseDir });
      if (path.resolve(baseDir) === path.resolve(claimRoot)) {
        const originalWrite = real.writeAtomicSync.bind(real);
        real.writeAtomicSync = (rel: string, content: string): AtomicWriteResult => {
          if (rel === claimRel && JSON.parse(content).holder_observation?.decision === 'takeover') {
            hits++;
            throw injected;
          }
          return originalWrite(rel, content);
        };
      }
      return real;
    };
    return { factory, hits: () => hits };
  }

  it('K03a fixed pool normal takeover audit binds the original operation', async () => {
    tmpDir = await createTrackedTempDir('skill-install-k03a-');
    const p = paths();
    fs.mkdirSync(p.bobDir, { recursive: true });
    await makeInstallations(makeAudit().audit).installFromDirectory({ sourceDirectory: makeSource() });
    const audit = makeAuditSink();

    let crashed = false;
    const crashSpy = wrapSkillVersions((real) => withVersions(real, {
      exportSkillVersion: async (input) => {
        if (!crashed) { crashed = true; throw new Error('simulated export crash'); }
        return real.exportSkillVersion(input);
      },
    }));
    await expect(makeInstallations(audit).installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills }))
      .rejects.toThrow(/cannot be exported/);
    crashSpy.mockRestore();
    const before = JSON.parse(fs.readFileSync(p.bobClaim, 'utf-8'));
    killHolderAt(p.bobClaim);

    const result = await makeInstallations(audit).installPublished({ name: 'myskill', targetSkillsDirectory: p.bobSkills });
    const rows = readAuditRows(p.auditFile);
    const takeovers = rows.filter((r) => r.type === 'skill_install_claim'
      && r.payload.includes('"result":"takeover"'));
    expect(takeovers).toHaveLength(1);
    const firstAcquired = rows.find((r) => r.type === 'skill_install_claim'
      && r.payload.includes('"result":"acquired"'));
    const completed = rows.find((r) => r.type === 'skill_install_completed');
    expect(takeovers[0].operationId).toBe(before.id);
    expect(takeovers[0].requestId).not.toBe(firstAcquired?.requestId);
    expect(takeovers[0].requestId).toBe(completed?.requestId);
    expect(completed?.operationId).toBe(before.id);
    expect(result.operationId).toBe(before.id);
    expect(result.sourceVersion).toBe(before.sourceVersion);
    expect(fs.readFileSync(path.join(p.bobTarget, 'SKILL.md'), 'utf-8')).toContain('# myskill v1');
    expect(fs.existsSync(p.bobClaim)).toBe(false);
  });

  it('K03b local partial normal takeover audit binds the original operation', async () => {
    tmpDir = await createTrackedTempDir('skill-install-k03b-');
    const src = makeSource();
    const audit = makeAuditSink();
    const crashSpy = wrapSkillVersions((real) => withVersions(real, {
      importSkill: async () => { throw new Error('simulated dispatch crash'); },
    }));
    await expect(makeInstallations(audit).installFromDirectory({ sourceDirectory: src }))
      .rejects.toThrow(/simulated dispatch crash/);
    crashSpy.mockRestore();
    const before = JSON.parse(fs.readFileSync(path.join(tmpDir, '.chestnut', 'skill-install', 'local', '.myskill.installing'), 'utf-8'));
    killHolderAt(path.join(tmpDir, '.chestnut', 'skill-install', 'local', '.myskill.installing'));

    const result = await makeInstallations(audit).installFromDirectory({ sourceDirectory: src });
    const rows = readAuditRows(paths().auditFile);
    const takeovers = rows.filter((r) => r.type === 'skill_install_claim'
      && r.payload.includes('"result":"takeover"'));
    const completed = rows.find((r) => r.type === 'skill_install_completed');
    expect(takeovers).toHaveLength(1);
    expect(takeovers[0].operationId).toBe(before.id);
    expect(takeovers[0].requestId).toBe(completed?.requestId);
    expect(completed?.operationId).toBe(before.id);
    expect(result.operationId).toBe(before.id);
    expect(fs.existsSync(path.join(tmpDir, '.chestnut', 'skill-install', 'local', '.myskill.installing')))
      .toBe(false);
  });

  it.each(['invalid', 'foreign', 'unknown', 'current'] as const)(
    'K04 rejected %s holder keeps the observed operation association and claim bytes',
    async (mode) => {
      tmpDir = await createTrackedTempDir('skill-install-k04-');
      const src = makeSource();
      const p = paths();
      fs.mkdirSync(path.dirname(paths().claimPath), { recursive: true });
      const capture = mode === 'invalid'
        ? { kind: 'captured', value: '{bad json' }
        : mode === 'foreign'
          ? {
            kind: 'captured',
            value: JSON.stringify({
              version: 1,
              pid: 99999,
              startTime: 'Sat May 18 10:30:00 2026',
              source: { platform: 'darwin', hostname: 'foreign-host', tzEnv: null, timeZone: 'UTC' },
              basis: 'posix-lstart-second',
              capturedAtMs: 1_000_000_000_000,
            }),
          }
          : mode === 'unknown'
            ? { kind: 'unknown', reason: 'identity_unverifiable', evidence: '' }
            : captureCurrentProcessRef();
      const intent = {
        schema_version: 4,
        token: `tok-k04-${mode}`,
        id: `install-k04-${mode}`,
        skillName: 'myskill',
        source: src,
        pid: 99999,
        startedAt: new Date().toISOString(),
        manifest: [],
        targets: [
          { id: 'user', state: 'pending', preState: 'absent' },
          { id: 'dispatch', state: 'pending', preState: 'absent' },
        ],
        holder: { version: 1, capture },
      };
      fs.writeFileSync(paths().claimPath, JSON.stringify(intent, null, 2));
      const claimBytes = fs.readFileSync(paths().claimPath, 'utf-8');
      const audit = makeAuditSink();

      const failure = await makeInstallations(audit).installFromDirectory({ sourceDirectory: src })
        .then(() => undefined, (error: unknown) => error);
      expect(failure).toBeInstanceOf(SkillInstallationError);
      const typed = failure as SkillInstallationError;
      expect(typed.kind).toBe('in_progress');
      expect(typed.details.operationId).toBe(intent.id);
      expect(typed.details.targets.every((t) => t.state === 'pending')).toBe(true);
      expect(fs.readFileSync(paths().claimPath, 'utf-8')).toBe(claimBytes);
      const rows = readAuditRows(paths().auditFile);
      const rejected = rows.find((r) => r.type === 'skill_install_claim'
        && r.payload.includes('"result":"rejected"'));
      expect(rejected?.operationId).toBe(intent.id);
      expect(rows.some((r) => r.type === 'skill_install_claim' && r.payload.includes('"result":"takeover"'))).toBe(false);
      expect(rows.find((r) => r.type === 'skill_install_failed')?.operationId).toBe(intent.id);
      expect(p).toBeDefined();
    },
  );

  it('K05 takeover primary failure plus FAILED audit failure keeps the primary and both facts', async () => {
    tmpDir = await createTrackedTempDir('skill-install-k05-');
    setupCli();
    const p = paths();
    fs.mkdirSync(p.bobDir, { recursive: true });
    fs.mkdirSync(p.bobSkills, { recursive: true });
    const fixedVersion = '1'.repeat(40);
    const intent = {
      schema_version: 3,
      token: 'tok-k05',
      id: 'install-k05',
      skillName: 'myskill',
      source: 'dispatch://myskill',
      sourceVersion: fixedVersion,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      targets: [{ id: 'claw', state: 'published', preState: 'absent' }],
    };
    fs.writeFileSync(p.bobClaim, JSON.stringify(intent, null, 2));
    const claimBytes = fs.readFileSync(p.bobClaim, 'utf-8');

    const primary = Object.assign(new Error('takeover write throw'), { code: 'EIO' });
    const auditError = new Error('failed audit sink');
    const { audit, counts } = selectiveAudit(makeAuditSink(), (type) =>
      type === 'skill_install_failed' ? auditError : undefined);
    const injection = takeoverWriteFault(p.bobSkills, '.myskill.installing', primary);
    const failure = await skillInstallClawCommand({ fsFactory: injection.factory }, 'bob', 'myskill', { audit })
      .then(() => undefined, (error: unknown) => error);
    const typed = ownerErrorOf(failure);
    expect(typed.kind).toBe('io_failed');
    expect(typed.cause).toBe(primary);
    expect(typed.details.operationId).toBe(intent.id);
    expect(typed.details.sourceVersion).toBe(fixedVersion);
    expect(typed.details.targets).toMatchObject([{ directory: p.bobTarget, state: 'published' }]);
    expect(typed.details.diagnostics.some((d) => d.stage === 'audit_emit' && d.path === 'skill_install_failed' && d.error === auditError)).toBe(true);
    expect(counts.get('skill_install_failed')).toBe(1);
    expect(injection.hits()).toBe(1);
    expect(fs.readFileSync(p.bobClaim, 'utf-8')).toBe(claimBytes);
  });

  it('K06 takeover CLAIM audit single-point failure fails without COMPLETED and keeps content', async () => {
    tmpDir = await createTrackedTempDir('skill-install-k06-');
    const src = makeSource();
    const p = paths();
    fs.mkdirSync(p.targetParent, { recursive: true });
    fs.mkdirSync(path.join(p.targetParent, 'myskill'), { recursive: true });
    fs.writeFileSync(path.join(p.targetParent, 'myskill', 'SKILL.md'), '# published before takeover\n');
    const intent = {
      schema_version: 4,
      token: 'tok-k06',
      id: 'install-k06',
      skillName: 'myskill',
      source: src,
      pid: 99999,
      startedAt: new Date().toISOString(),
      manifest: [],
      targets: [
        { id: 'user', state: 'published', preState: 'absent' },
        { id: 'dispatch', state: 'published', preState: 'absent' },
      ],
    };
    fs.mkdirSync(path.dirname(paths().claimPath), { recursive: true });
    fs.writeFileSync(paths().claimPath, JSON.stringify(intent, null, 2));

    const errorA = new Error('takeover claim audit sink');
    const { audit, counts } = selectiveAudit(makeAuditSink(), (type, hit) =>
      type === 'skill_install_claim' && hit === 1 ? errorA : undefined);
    const failure = await makeInstallations(audit).installFromDirectory({ sourceDirectory: src })
      .then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(SkillInstallationError);
    const typed = failure as SkillInstallationError;
    expect(typed.cause).toBe(errorA);
    expect(typed.details.operationId).toBe(intent.id);
    expect(typed.details.targets.every((t) => t.state === 'published')).toBe(true);
    expect(typed.details.diagnostics.some((d) => d.stage === 'audit_emit' && d.path === 'skill_install_claim' && d.error === errorA)).toBe(true);
    expect(counts.get('skill_install_completed') ?? 0).toBe(0);
    expect(counts.get('skill_install_failed')).toBe(1);
    const rows = readAuditRows(paths().auditFile);
    expect(rows.some((r) => r.type === 'skill_install_completed')).toBe(false);
    expect(rows.find((r) => r.type === 'skill_install_failed')?.operationId).toBe(intent.id);
    expect(fs.readFileSync(path.join(p.targetParent, 'myskill', 'SKILL.md'), 'utf-8')).toBe('# published before takeover\n');
    expect(fs.existsSync(paths().claimPath)).toBe(false);
  });
});
