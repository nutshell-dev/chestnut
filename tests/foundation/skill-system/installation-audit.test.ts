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
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { createAuditWriter, type AuditLog } from '../../../src/foundation/audit/index.js';
import {
  createSkillInstallations,
  createSkillVersions,
  SkillInstallationError,
  SkillSystem,
} from '../../../src/foundation/skill-system/index.js';
import { SKILL_COMMIT_PROOF } from '../../../src/foundation/skill-system/skill-paths.js';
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
      fsFactory: defaultFactory,
      audit: makeAudit().audit,
    });
    expect(await versions.loadPublished('myskill')).toContain('# myskill v1');
  });
});
