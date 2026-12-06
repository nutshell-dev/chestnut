/**
 * Phase 2319 Step C3：结构化提交事实、原始进程诊断与审计失败保全。
 *
 * 使用真实 Git 完成提交，仅在固定 exec/audit/FileSystem 缝注入故障；不把
 * signal+exitCode 当普通 CAS，不用 not_applied 覆盖已提交窗口。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, execSync } from 'child_process';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import {
  VersionStoreError,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { createVersionStoreAuditFailure } from '../../../src/foundation/version-store/audit-emit.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';

const gitAvailable = (() => {
  try { execSync('which git', { stdio: 'ignore' }); return true; } catch { return false; }
})();
const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1' };
type Exec = typeof realExec;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

function diagnosticFiles(repositoryDir: string): string[] {
  const dir = path.join(repositoryDir, '.git', 'version-store', 'diagnostics');
  return fsSync.readdirSync(dir).filter(name => name.endsWith('.json')).map(name => path.join(dir, name));
}

describe.skipIf(!gitAvailable)('VersionStore 结构化失败事实（Phase 2319 Step C3）', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-store-failure-facts-');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  async function fixture(options?: {
    exec?: Exec;
    audit?: ReturnType<typeof makeAudit>['audit'];
    wrapFs?: (fs: NodeFileSystem) => FileSystem;
  }) {
    const repositoryDir = path.join(tmpDir, 'repo');
    const workspaceParent = path.join(tmpDir, 'workspaces');
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const { audit } = makeAudit();
    const nodeFs = new NodeFileSystem({ baseDir: repositoryDir });
    const fs = options?.wrapFs?.(nodeFs) ?? nodeFs;
    const store = await createGitVersionStore(
      { repositoryDir, workspaceParent, fs, audit: options?.audit ?? audit, openMode: 'create-if-absent' },
      options?.exec ?? realExec,
    );
    const base = await store.readPublished();
    return { repositoryDir, workspaceParent, store, base };
  }

  async function candidate(store: VersionStore, base: VersionId, tag: string) {
    const ws = await store.begin({ operationId: `${tag}-begin`, base });
    const file = path.join(ws.path, 'skills', 'a', 'SKILL.md');
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, `content for ${tag}\n`);
    return {
      ws,
      version: await store.save({ workspaceId: ws.id, operationId: `${tag}-save`, message: tag }),
    };
  }

  it('正常非零保留完整 stdout/stderr/output/cause；短 message 不截断唯一原文', async () => {
    const f = await fixture();
    const edit = await candidate(f.store, f.base, 'large-diagnostic');
    const large = `unique-diagnostic-${'甲乙'.repeat(8_000)}-end`;
    const cause = new ProcessExecError({
      message: 'injected log failure',
      exitCode: 128,
      output: `combined:${large}`,
      stderr: `stderr:${large}`,
    }) as ProcessExecError & { stdout?: string };
    cause.stdout = `stdout:${large}`;
    const logFailure: Exec = (async (cmd: string, args: string[], opts: unknown) => {
      if (cmd === 'git' && args.includes('rev-list')) throw cause;
      return realExec(cmd, args, opts as never);
    }) as Exec;
    const store = await createGitVersionStore({
      repositoryDir: f.repositoryDir,
      workspaceParent: f.workspaceParent,
      fs: new NodeFileSystem({ baseDir: f.repositoryDir }),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, logFailure);

    const error = await store.publish({
      operationId: 'large-diagnostic-publish',
      candidate: edit.version,
      prefix: 'skills/a',
      expectedPathRevision: null,
      metadata: 'm',
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VersionStoreError);
    const typed = error as VersionStoreError;
    expect(typed.kind).toBe('backend_failure');
    expect(typed.cause).toBe(cause);
    expect(typed.context).toMatchObject({ stage: 'observe', commit: { kind: 'unknown' } });
    const evidence = typed.context.evidence.join('\n');
    expect(evidence).toContain(`stdout:${large}`);
    expect(evidence).toContain(`stderr:${large}`);
    expect(evidence).toContain(`combined:${large}`);
    expect(typed.message.length).toBeLessThan(500);
  });

  it('publish CAS 的 signal+exitCode 是 backend_failure/unknown，绝不进入 busy 重试', async () => {
    const f = await fixture();
    const edit = await candidate(f.store, f.base, 'signal-cas');
    const published = git(f.repositoryDir, 'rev-parse', 'refs/version/published');
    const cause = new ProcessExecError({
      message: 'killed after possible ref update',
      exitCode: 1,
      signal: 'SIGTERM',
      output: 'combined-signal-evidence',
      stderr: 'stderr-signal-evidence',
    });
    let casCalls = 0;
    const signalExec: Exec = (async (cmd: string, args: string[], opts: unknown) => {
      if (cmd === 'git' && args.includes('update-ref') && args.includes('refs/version/published')) {
        casCalls++;
        throw cause;
      }
      return realExec(cmd, args, opts as never);
    }) as Exec;
    const store = await createGitVersionStore({
      repositoryDir: f.repositoryDir,
      workspaceParent: f.workspaceParent,
      fs: new NodeFileSystem({ baseDir: f.repositoryDir }),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, signalExec);

    const error = await store.publish({
      operationId: 'signal-cas-publish',
      candidate: edit.version,
      prefix: 'skills/a',
      expectedPathRevision: null,
      metadata: 'm',
    }).catch((e: unknown) => e);
    expect(casCalls).toBe(1);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure',
      cause,
      context: { stage: 'publish_commit', operationId: 'signal-cas-publish', commit: { kind: 'unknown' } },
    });
    expect(git(f.repositoryDir, 'rev-parse', 'refs/version/published')).toBe(published);
  });

  it('save 已提交后成功审计失败：loud backend_failure 且 commit=applied(version)，原文落独立诊断', async () => {
    const auditError = new Error('saved audit unavailable');
    const { audit } = makeAudit();
    const failingAudit = {
      ...audit,
      write: (type: string, ...cols: (string | number)[]) => {
        if (type === VERSION_STORE_AUDIT_EVENTS.VERSION_SAVED) throw auditError;
        audit.write(type, ...cols);
      },
    };
    const f = await fixture({ audit: failingAudit });
    const ws = await f.store.begin({ operationId: 'audit-applied-begin', base: f.base });
    const file = path.join(ws.path, 'skills', 'a', 'SKILL.md');
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, 'committed before audit\n');

    const error = await f.store.save({
      workspaceId: ws.id,
      operationId: 'audit-applied-save',
      message: 'audit applied',
    }).catch((e: unknown) => e);
    const version = git(f.repositoryDir, 'rev-parse', `refs/version/workspaces/${ws.id}`);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure',
      cause: auditError,
      context: { stage: 'audit', operationId: 'audit-applied-save', commit: { kind: 'applied', version } },
    });
    const files = diagnosticFiles(f.repositoryDir);
    expect(files).toHaveLength(1);
    const diagnostic = JSON.parse(fsSync.readFileSync(files[0], 'utf8')) as {
      commit: { kind: string; version?: string };
      auditError: { message: string };
      businessError: unknown;
    };
    expect(diagnostic.commit).toEqual({ kind: 'applied', version });
    expect(diagnostic.auditError.message).toBe(auditError.message);
    expect(diagnostic.businessError).toBeNull();
  });

  it('业务错误 + audit + 诊断磁盘双失败以 AggregateError 保留全部原因和 applied(version)', async () => {
    const business = new VersionStoreError('backend_failure', 'original business failure', {
      context: { stage: 'save_receipt', evidence: ['original-evidence'], commit: { kind: 'unknown' } },
    });
    const auditError = new Error('audit broken');
    const diskError = new Error('diagnostic disk broken');
    const fs = {
      ensureDir: async () => undefined,
      writeAtomic: async () => { throw diskError; },
    } as unknown as FileSystem;
    const error = await createVersionStoreAuditFailure(fs, {
      event: VERSION_STORE_AUDIT_EVENTS.VERSION_SAVE_FAILED,
      detail: { stderr: 'untruncated-original-stderr' },
    }, {
      stage: 'save_receipt',
      operationId: 'dual-failure',
      evidence: ['original-evidence'],
      commit: { kind: 'applied', version: 'fixed-version' as VersionId },
    }, auditError, business);

    expect(error.kind).toBe('persistence_unconfirmed');
    expect(error.context).toMatchObject({
      stage: 'audit',
      operationId: 'dual-failure',
      commit: { kind: 'applied', version: 'fixed-version' },
    });
    expect(error.cause).toBeInstanceOf(AggregateError);
    expect((error.cause as AggregateError).errors).toEqual([business, auditError, diskError]);
  });

  it('完成记录 fsync 非 durable 不静默：persistence_unconfirmed 仍带已提交 version', async () => {
    const durabilityError = new Error('directory fsync failed') as NodeJS.ErrnoException;
    const f = await fixture({
      wrapFs: fs => new Proxy(fs, {
        get(target, property, receiver) {
          if (property === 'syncSync') {
            return (rel: string) => {
              if (path.dirname(rel).endsWith(`${path.sep}operations`)) {
                const revision = target.readSync(rel).trim();
                const raw = execFileSync('git', [
                  '--git-dir', target.resolve('.git'),
                  'cat-file', 'blob', `${revision}:record.json`,
                ], { encoding: 'utf8', env: GIT_ENV });
                const record = JSON.parse(raw) as { kind?: string; data?: { status?: string } };
                if (record.kind === 'save' && record.data?.status === 'completed') throw durabilityError;
              }
              target.syncSync(rel);
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    });
    const ws = await f.store.begin({ operationId: 'non-durable-begin', base: f.base });
    const file = path.join(ws.path, 'skills', 'a', 'SKILL.md');
    fsSync.mkdirSync(path.dirname(file), { recursive: true });
    fsSync.writeFileSync(file, 'non durable receipt\n');
    const error = await f.store.save({
      workspaceId: ws.id,
      operationId: 'non-durable-save',
      message: 'non durable',
    }).catch((e: unknown) => e);
    const version = git(f.repositoryDir, 'rev-parse', `refs/version/workspaces/${ws.id}`);

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'persistence_unconfirmed',
      cause: durabilityError,
      context: { stage: 'save_receipt', operationId: 'non-durable-save', commit: { kind: 'applied', version } },
    });
  });
});
