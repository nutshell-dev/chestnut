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
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import {
  VersionStoreError,
  type VersionId,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { createVersionStoreAuditFailure } from '../../../src/foundation/version-store/audit-emit.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  deterministicGate,
  expectRawSignalFailure,
  injectGitFaultOnce,
  makeSignalFailure,
} from './operation-test-helper.js';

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
    const signalFailure = makeSignalFailure('main-wrapper-signal');
    const cause = signalFailure.cause;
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
    expectRawSignalFailure(error, signalFailure);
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

  it('K: journal hash-object 成功 warning 原文进入 audit，begin 正常完成', async () => {
    const warning = 'warning: journal-hash-object-unique\n';
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(args => args.includes('hash-object'), gate, { warning });
    const { audit, events } = makeAudit();
    const f = await fixture({ exec: injected.execute, audit });

    const pending = f.store.begin({ operationId: 'journal-warning-begin', base: f.base });
    try { await gate.entered; } finally { gate.release(); }
    const workspace = await pending;

    expect(workspace.id).toMatch(/^ws-/);
    expect(injected.hits()).toBe(1);
    expect(events.some(event => event[0] === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC &&
      event[2] === `stderr=${warning}`)).toBe(true);
  });

  it('K: owned journal 诊断 audit 故障落盘并 loud，保留原 warning', async () => {
    const f = await fixture();
    const warning = 'warning: owned-audit-fallback-unique\n';
    const auditError = new Error('owned diagnostic audit failed');
    const { audit } = makeAudit();
    const failingAudit = {
      ...audit,
      write: (type: string, ...cols: (string | number)[]) => {
        if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC) throw auditError;
        audit.write(type, ...cols);
      },
    };
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(args => args.includes('hash-object'), gate, { warning });
    const store = await createGitVersionStore({
      repositoryDir: f.repositoryDir,
      workspaceParent: f.workspaceParent,
      fs: new NodeFileSystem({ baseDir: f.repositoryDir }),
      audit: failingAudit,
      openMode: 'create-if-absent',
    }, injected.execute);

    const pending = store.begin({ operationId: 'owned-audit-failure-begin', base: f.base });
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending.catch((cause: unknown) => cause);

    expect(error).toMatchObject({
      kind: 'backend_failure',
      cause: auditError,
      context: { stage: 'audit', operationId: 'owned-audit-failure-begin' },
    });
    expect(injected.hits()).toBe(1);
    const files = diagnosticFiles(f.repositoryDir);
    expect(files).toHaveLength(1);
    const diagnostic = JSON.parse(fsSync.readFileSync(files[0], 'utf8')) as {
      diagnostic: { stderr: string };
      auditError: { message: string };
    };
    expect(diagnostic.diagnostic.stderr).toBe(warning);
    expect(diagnostic.auditError.message).toBe(auditError.message);
  });

  it('K: owned audit 与诊断写双失败时 AggregateError 同时保留两个原因', async () => {
    const warning = 'warning: owned-dual-failure-unique\n';
    const auditError = new Error('owned audit unavailable');
    const diskError = new Error('owned diagnostic disk unavailable');
    const { audit } = makeAudit();
    const failingAudit = {
      ...audit,
      write: (type: string, ...cols: (string | number)[]) => {
        if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC) throw auditError;
        audit.write(type, ...cols);
      },
    };
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(args => args.includes('hash-object'), gate, { warning });
    const f = await fixture();
    const nodeFs = new NodeFileSystem({ baseDir: f.repositoryDir });
    const fs = new Proxy(nodeFs, {
      get(target, property, receiver) {
        if (property === 'writeAtomic') {
          return (rel: string, body: string) => {
            if (rel.startsWith('.git/version-store/diagnostics/')) throw diskError;
            return target.writeAtomic(rel, body);
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const store = await createGitVersionStore({
      repositoryDir: f.repositoryDir,
      workspaceParent: f.workspaceParent,
      fs,
      audit: failingAudit,
      openMode: 'create-if-absent',
    }, injected.execute);

    const pending = store.begin({ operationId: 'owned-dual-failure-begin', base: f.base });
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending.catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({ kind: 'persistence_unconfirmed', context: { stage: 'audit' } });
    const cause = (error as VersionStoreError).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    expect((cause as AggregateError).errors).toEqual([auditError, diskError]);
    expect(injected.hits()).toBe(1);
    expect(diagnosticFiles(f.repositoryDir)).toEqual([]);
  });

  it('K: journal signal+exitCode 保留完整 stdout/stderr/output，且不缩成 message 头', async () => {
    const f = await fixture();
    const failure = makeSignalFailure('journal-wrapper-signal');
    const operationId = 'journal-signal-inspection';
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('rev-parse') && args.includes(operationRef(operationId)),
      gate,
      { cause: failure.cause },
    );
    const store = await createGitVersionStore({
      repositoryDir: f.repositoryDir,
      workspaceParent: f.workspaceParent,
      fs: new NodeFileSystem({ baseDir: f.repositoryDir }),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, injected.execute);

    const pending = store.inspectOperation(operationId).catch((cause: unknown) => cause);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toMatchObject({ kind: 'backend_failure', context: { operationId, commit: { kind: 'unknown' } } });
    expectRawSignalFailure(error, failure);
    expect(injected.hits()).toBe(1);
  });

  it.each(['journal', 'git'] as const)(
    'K: published 已应用后 %s 诊断故障仍为 applied 原版本，不写 conflict 且重试不重发',
    async channel => {
      const f = await fixture();
      const edit = await candidate(f.store, f.base, `applied-${channel}-diagnostic`);
      const operationId = `applied-${channel}-diagnostic-publish`;
      const warning = `warning: applied-${channel}-diagnostic-unique\n`;
      const auditError = new Error(`applied ${channel} diagnostic audit failed`);
      const { audit, events } = makeAudit();
      const failingAudit = {
        ...audit,
        write: (type: string, ...cols: (string | number)[]) => {
          if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC) throw auditError;
          audit.write(type, ...cols);
        },
      };
      const gate = deterministicGate();
      let publishedApplied = false;
      let publishedUpdates = 0;
      const injected = injectGitFaultOnce(args => channel === 'git'
        ? args.includes('update-ref') && args.includes('refs/version/published')
        : publishedApplied && args.includes('hash-object'), gate, { warning });
      const exec = (async (file: string, args: string[], opts: unknown) => {
        const publishedUpdate = file === 'git' && args.includes('update-ref') &&
          args.includes('refs/version/published');
        if (publishedUpdate) publishedUpdates++;
        if (channel === 'journal' && publishedUpdate) {
          const result = await realExec(file as 'git', args, opts as never);
          publishedApplied = true;
          return result;
        }
        return injected.execute(file as 'git', args, opts as never);
      }) as Exec;
      const store = await createGitVersionStore({
        repositoryDir: f.repositoryDir,
        workspaceParent: f.workspaceParent,
        fs: new NodeFileSystem({ baseDir: f.repositoryDir }),
        audit: failingAudit,
        openMode: 'create-if-absent',
      }, exec);
      const input = {
        operationId,
        candidate: edit.version,
        prefix: 'skills/a',
        expectedPathRevision: null,
        metadata: 'applied diagnostic',
      };

      const pending = store.publish(input).catch((cause: unknown) => cause);
      try { await gate.entered; } finally { gate.release(); }
      const error = await pending;
      const appliedVersion = git(f.repositoryDir, 'rev-parse', 'refs/version/published');

      expect(appliedVersion).not.toBe(f.base);
      expect(error).toMatchObject({
        kind: 'backend_failure',
        cause: auditError,
        context: {
          stage: 'audit',
          operationId,
          commit: { kind: 'applied', version: appliedVersion },
        },
      });
      expect(events.filter(event => event[0] === VERSION_STORE_AUDIT_EVENTS.PUBLISH_CONFLICT)).toEqual([]);
      expect(publishedUpdates).toBe(1);
      expect(injected.hits()).toBe(1);
      const files = diagnosticFiles(f.repositoryDir);
      expect(files).toHaveLength(1);
      const diagnostic = JSON.parse(fsSync.readFileSync(files[0], 'utf8')) as {
        diagnostic: { stderr: string };
        commit: { kind: string; version: string };
      };
      expect(diagnostic.diagnostic.stderr).toBe(warning);
      expect(diagnostic.commit).toEqual({ kind: 'applied', version: appliedVersion });

      let replayPublishedUpdates = 0;
      const replayExec = (async (file: string, args: string[], opts: unknown) => {
        if (file === 'git' && args.includes('update-ref') && args.includes('refs/version/published')) {
          replayPublishedUpdates++;
        }
        return realExec(file as 'git', args, opts as never);
      }) as Exec;
      const replayStore = await createGitVersionStore({
        repositoryDir: f.repositoryDir,
        workspaceParent: f.workspaceParent,
        fs: new NodeFileSystem({ baseDir: f.repositoryDir }),
        audit: makeAudit().audit,
        openMode: 'create-if-absent',
      }, replayExec);
      await expect(replayStore.publish(input)).resolves.toEqual({ kind: 'published', version: appliedVersion });
      expect(replayPublishedUpdates).toBe(0);
      expect(git(f.repositoryDir, 'rev-parse', 'refs/version/published')).toBe(appliedVersion);
    },
  );
});
