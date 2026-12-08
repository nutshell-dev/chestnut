import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import type { AuditLog } from '../../../src/foundation/audit/index.js';
import type { AtomicWriteResult, FileSystem } from '../../../src/foundation/fs/index.js';
import { exec as realExec, ProcessExecError } from '../../../src/foundation/process-exec/index.js';
import {
  inspectVersionRepository,
  VersionStoreError,
  type VersionStore,
} from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { operationRef } from '../../../src/foundation/version-store/operation-journal.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  convertOperationsToLegacyFixture,
  deterministicGate,
  injectGitFaultOnce,
} from './operation-test-helper.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
const DESCRIPTOR = '.version-store-repository.json';
const LOCK = '.version-store-init.lock';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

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

function descriptor(dir: string): { repositoryId: string; state: string; storageFormat: number } {
  return JSON.parse(fsSync.readFileSync(path.join(dir, DESCRIPTOR), 'utf8')) as {
    repositoryId: string; state: string; storageFormat: number;
  };
}

function nestedCauses(error: unknown): unknown[] {
  if (error === null || (typeof error !== 'object' && typeof error !== 'function')) return [error];
  const cause = (error as { cause?: unknown }).cause;
  return [
    error,
    ...(error instanceof AggregateError ? error.errors.flatMap(nestedCauses) : []),
    ...(cause === undefined ? [] : nestedCauses(cause)),
  ];
}

describe('VersionStore explicit repository lifecycle (Phase 2319 D)', () => {
  let tmpDir: string;
  let repositoryDir: string;
  let workspaceParent: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-repository-lifecycle-');
    repositoryDir = path.join(tmpDir, 'repo');
    workspaceParent = path.join(tmpDir, 'workspaces');
  });

  afterEach(async () => {
    await cleanupTempDir(tmpDir);
  });

  function repoFs(): NodeFileSystem {
    return new NodeFileSystem({ baseDir: repositoryDir });
  }

  async function open(
    openMode: 'existing' | 'create-if-absent' = 'create-if-absent',
    fs: FileSystem = repoFs(),
    execute: typeof realExec = realExec,
    audit: AuditLog = makeAudit().audit,
  ): Promise<VersionStore> {
    return createGitVersionStore({
      repositoryDir, workspaceParent, fs, audit, openMode,
    }, execute);
  }

  it('existing + absent fails with repository_absent and creates no root, descriptor, lock or Git files', async () => {
    const before = treeFact(tmpDir);
    const error = await open('existing').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect((error as VersionStoreError).kind).toBe('repository_absent');
    expect(treeFact(tmpDir)).toBe(before);
    expect(fsSync.existsSync(repositoryDir)).toBe(false);
  });

  it('foreign Git and unknown descriptors are rejected without adoption or marker writes', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    git(repositoryDir, 'init');
    const foreignBefore = treeFact(repositoryDir);
    const foreignError = await open('create-if-absent').catch((e: unknown) => e);
    expect(foreignError).toMatchObject({ kind: 'repository_incompatible' });
    expect(treeFact(repositoryDir)).toBe(foreignBefore);
    expect(fsSync.existsSync(path.join(repositoryDir, DESCRIPTOR))).toBe(false);

    const unknownDir = path.join(tmpDir, 'unknown');
    fsSync.mkdirSync(unknownDir, { recursive: true });
    fsSync.writeFileSync(path.join(unknownDir, DESCRIPTOR), JSON.stringify({
      schema: 1, repositoryId: 'do-not-change', backend: 'unknown', state: 'ready', storageFormat: 1,
    }));
    const unknownBefore = treeFact(unknownDir);
    const unknownError = await createGitVersionStore({
      repositoryDir: unknownDir,
      workspaceParent,
      fs: new NodeFileSystem({ baseDir: unknownDir }),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, realExec).catch((e: unknown) => e);
    expect(unknownError).toMatchObject({ kind: 'repository_incompatible' });
    expect(treeFact(unknownDir)).toBe(unknownBefore);
  });

  for (const openMode of ['existing', 'create-if-absent'] as const) {
    for (const fault of [
      'missing-backend', 'missing-published', 'published-is-blob', 'wrong-HEAD',
      'git-EIO', 'git-signal',
    ] as const) {
      it(`ready ${fault} is rejected with zero writes in ${openMode} mode`, async () => {
        fsSync.mkdirSync(repositoryDir, { recursive: true });
        await open();
        const published = git(repositoryDir, 'rev-parse', 'refs/version/published');
        const preservePublished = (): void => {
          git(repositoryDir, 'update-ref', 'refs/version/published-backup', published);
        };
        switch (fault) {
          case 'missing-backend':
            fsSync.renameSync(path.join(repositoryDir, '.git'), path.join(tmpDir, 'git-backend-backup'));
            break;
          case 'missing-published':
            preservePublished();
            git(repositoryDir, 'update-ref', '-d', 'refs/version/published');
            break;
          case 'published-is-blob': {
            preservePublished();
            const blobSource = path.join(tmpDir, 'published-blob.txt');
            fsSync.writeFileSync(blobSource, 'a blob is not a published commit\n');
            const blob = git(repositoryDir, 'hash-object', '-w', blobSource);
            git(repositoryDir, 'update-ref', 'refs/version/published', blob);
            break;
          }
          case 'wrong-HEAD':
            git(repositoryDir, 'symbolic-ref', 'HEAD', 'refs/heads/not-published');
            break;
          case 'git-EIO':
          case 'git-signal':
            break;
        }
        const before = treeFact(tmpDir);
        const calls: string[][] = [];
        let injections = 0;
        let fileWrites = 0;
        const inner = repoFs();
        const writeMethods = new Set(['writeAtomic', 'writeAtomicExisting', 'writeExclusive', 'append', 'ensureDir']);
        const countedFs = new Proxy(inner, {
          get(target, property) {
            const value = Reflect.get(target, property, target);
            if (writeMethods.has(String(property))) {
              return async (...args: unknown[]) => {
                fileWrites++;
                return (value as (...args: unknown[]) => unknown).apply(target, args);
              };
            }
            return typeof value === 'function'
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          },
        }) as FileSystem;
        const execute: typeof realExec = async (command, args, options) => {
          calls.push(args);
          if (
            (fault === 'git-EIO' || fault === 'git-signal') &&
            args.includes('symbolic-ref') && args.includes('HEAD')
          ) {
            injections++;
            if (fault === 'git-EIO') {
              throw Object.assign(new Error('injected Git EIO'), { code: 'EIO' });
            }
            throw Object.assign(new Error('injected Git signal'), {
              exitCode: null, signal: 'SIGTERM', killed: true, output: 'injected Git signal',
            });
          }
          return realExec(command, args, options);
        };

        const rejectedAudit = makeAudit();
        let auditAttempts = 0;
        rejectedAudit.audit.write = () => {
          auditAttempts++;
          throw new Error('audit failure must not trigger diagnostics before admission');
        };
        const error = await open(openMode, countedFs, execute, rejectedAudit.audit).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(VersionStoreError);
        expect((error as VersionStoreError).kind).toBe(
          fault === 'git-EIO' || fault === 'git-signal' ? 'observation_failed' : 'repository_incompatible',
        );
        if (fault === 'git-EIO' || fault === 'git-signal') expect(injections).toBe(1);
        expect(auditAttempts).toBe(0);
        const gitWrites = calls.filter(args =>
          args.includes('init') ||
          (args.includes('config') && !args.includes('--get') && !args.includes('--get-regexp')) ||
          (args.includes('symbolic-ref') && args.includes('refs/version/published')) ||
          args.includes('update-ref'));
        expect(gitWrites).toEqual([]);
        expect(fileWrites).toBe(0);
        expect(treeFact(tmpDir)).toBe(before);
      });
    }
  }

  it('D: locator upgrade rejects a conflicting association without overwriting it', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const store = await open();
    const base = await store.readPublished();
    const workspace = await store.begin({ operationId: 'locator-conflict', base });
    const identity = descriptor(repositoryDir).repositoryId;
    const creation = git(repositoryDir, 'rev-parse', operationRef('locator-conflict'));
    const locator = `refs/version/workspace-records/${workspace.id}`;
    git(repositoryDir, 'update-ref', locator, base);
    fsSync.writeFileSync(path.join(repositoryDir, DESCRIPTOR), JSON.stringify({
      ...descriptor(repositoryDir), state: 'ready', storageFormat: 2,
    }));
    await expect(open('existing')).rejects.toMatchObject({ kind: 'record_corrupt' });
    expect(descriptor(repositoryDir)).toMatchObject({
      repositoryId: identity, state: 'initializing', storageFormat: 2,
    });
    expect(git(repositoryDir, 'rev-parse', locator)).toBe(base);
    expect(git(repositoryDir, 'rev-parse', operationRef('locator-conflict'))).toBe(creation);
    git(repositoryDir, 'update-ref', '-d', locator);
    await open('existing');
    expect(descriptor(repositoryDir)).toMatchObject({
      repositoryId: identity, state: 'ready', storageFormat: 3,
    });
    expect(git(repositoryDir, 'rev-parse', locator)).toBe(creation);
  });

  it.each(['missing-backend', 'missing-published', 'published-is-blob', 'wrong-HEAD'] as const)(
    'D: initializing format 2 with %s is never repaired by git init', async fault => {
      fsSync.mkdirSync(repositoryDir, { recursive: true });
      await open();
      const published = git(repositoryDir, 'rev-parse', 'refs/version/published');
      switch (fault) {
        case 'missing-backend':
          fsSync.renameSync(path.join(repositoryDir, '.git'), path.join(tmpDir, 'initializing-git-backup'));
          break;
        case 'missing-published':
          git(repositoryDir, 'update-ref', '-d', 'refs/version/published');
          break;
        case 'published-is-blob': {
          const source = path.join(tmpDir, 'initializing-published-blob');
          fsSync.writeFileSync(source, 'not a commit\n');
          git(repositoryDir, 'update-ref', 'refs/version/published', git(repositoryDir, 'hash-object', '-w', source));
          break;
        }
        case 'wrong-HEAD':
          git(repositoryDir, 'symbolic-ref', 'HEAD', 'refs/heads/not-published');
          break;
      }
      fsSync.writeFileSync(path.join(repositoryDir, DESCRIPTOR), JSON.stringify({
        ...descriptor(repositoryDir), state: 'initializing', storageFormat: 2,
      }));
      const calls: string[][] = [];
      const execute: typeof realExec = async (command, args, options) => {
        calls.push([...args]);
        return realExec(command, args, options);
      };
      await expect(open('existing', repoFs(), execute)).rejects.toBeInstanceOf(VersionStoreError);
      expect(calls.filter(args => args.includes('init') || args.includes('update-ref') ||
        (args.includes('config') && !args.includes('--get') && !args.includes('--get-regexp')) ||
        (args.includes('symbolic-ref') && args.includes('refs/version/published')))).toEqual([]);
      expect(descriptor(repositoryDir)).toMatchObject({ state: 'initializing', storageFormat: 2 });
      if (fault === 'missing-backend') {
        expect(fsSync.existsSync(path.join(repositoryDir, '.git'))).toBe(false);
      } else if (fault === 'wrong-HEAD') {
        expect(git(repositoryDir, 'symbolic-ref', 'HEAD')).toBe('refs/heads/not-published');
      } else if (fault === 'missing-published') {
        expect(git(repositoryDir, 'for-each-ref', '--format=%(refname)', 'refs/version/published')).toBe('');
      } else {
        expect(git(repositoryDir, 'cat-file', '-t', published)).toBe('commit');
      }
    },
  );

  it('initializing resume does not create published when another ref disproves first emptiness', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    await open();
    const published = git(repositoryDir, 'rev-parse', 'refs/version/published');
    git(repositoryDir, 'update-ref', 'refs/version/pre-existing-fact', published);
    git(repositoryDir, 'update-ref', '-d', 'refs/version/published');
    const descriptorPath = path.join(repositoryDir, DESCRIPTOR);
    const interrupted = { ...descriptor(repositoryDir), state: 'initializing', storageFormat: 1 };
    fsSync.writeFileSync(descriptorPath, JSON.stringify(interrupted));
    const configBefore = fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'), 'utf8');
    const refsBefore = git(repositoryDir, 'for-each-ref', '--format=%(refname)');

    const error = await open('existing').catch((e: unknown) => e);
    expect(error).toMatchObject({ kind: 'repository_incompatible' });
    expect(fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'), 'utf8')).toBe(configBefore);
    expect(git(repositoryDir, 'for-each-ref', '--format=%(refname)')).toBe(refsBefore);
    expect(refsBefore).not.toContain('refs/version/published\n');
    expect(fsSync.readFileSync(descriptorPath, 'utf8')).toBe(JSON.stringify(interrupted));
  });

  it('ready open bypasses a preplaced init lock and preserves all repository bytes and mtimes', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    await open();
    const identity = descriptor(repositoryDir).repositoryId;
    fsSync.writeFileSync(path.join(repositoryDir, LOCK), 'residual-lock-not-owned');
    const before = treeFact(repositoryDir);
    await open('existing');
    expect(treeFact(repositoryDir)).toBe(before);
    expect(descriptor(repositoryDir)).toMatchObject({ repositoryId: identity, state: 'ready', storageFormat: 3 });
    expect(fsSync.readFileSync(path.join(repositoryDir, LOCK), 'utf8')).toBe('residual-lock-not-owned');
  });

  it('non-durable initializing receipt stops before git init; resume syncs and keeps repositoryId', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const inner = repoFs();
    let injected = 0;
    let syncs = 0;
    const flaky = new Proxy(inner, {
      get(target, property) {
        if (property === 'writeAtomic') {
          return async (rel: string, content: string): Promise<AtomicWriteResult> => {
            const result = await target.writeAtomic(rel, content);
            if (rel === DESCRIPTOR && content.includes('"state":"initializing"') && injected++ === 0) {
              return { kind: 'committed_durability_unknown', error: new Error('injected directory fsync unknown') };
            }
            return result;
          };
        }
        if (property === 'syncSync') {
          return (rel: string): void => { syncs++; target.syncSync(rel); };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as FileSystem;

    const first = await open('create-if-absent', flaky).catch((e: unknown) => e);
    expect(first).toMatchObject({ kind: 'persistence_unconfirmed' });
    expect(fsSync.existsSync(path.join(repositoryDir, '.git'))).toBe(false);
    expect(fsSync.existsSync(path.join(repositoryDir, LOCK))).toBe(false);
    const identity = descriptor(repositoryDir).repositoryId;
    expect((await inspectVersionRepository({ repositoryDir, fs: repoFs() })).kind).toBe('incomplete');

    await open('existing', flaky);
    expect(descriptor(repositoryDir)).toMatchObject({ repositoryId: identity, state: 'ready', storageFormat: 3 });
    expect(syncs).toBeGreaterThanOrEqual(2);
    expect(git(repositoryDir, 'config', 'core.fsync')).toBe('all');
    expect(git(repositoryDir, 'config', 'core.fsyncMethod')).toBe('fsync');
  });

  it('non-durable ready receipt stops success; next ready open confirms the same identity without a lock', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const inner = repoFs();
    let readyWrites = 0;
    const flaky = new Proxy(inner, {
      get(target, property) {
        if (property === 'writeAtomic') {
          return async (rel: string, content: string): Promise<AtomicWriteResult> => {
            const result = await target.writeAtomic(rel, content);
            if (rel === DESCRIPTOR && content.includes('"state":"ready"') && readyWrites++ === 0) {
              return { kind: 'committed_platform_limited', error: Object.assign(new Error('limited'), { code: 'EINVAL' }) };
            }
            return result;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    }) as FileSystem;
    const first = await open('create-if-absent', flaky).catch((e: unknown) => e);
    expect(first).toMatchObject({ kind: 'persistence_unconfirmed' });
    const identity = descriptor(repositoryDir).repositoryId;
    fsSync.writeFileSync(path.join(repositoryDir, LOCK), 'ready-fast-path-must-ignore');

    await open('existing');
    expect(descriptor(repositoryDir)).toMatchObject({ repositoryId: identity, state: 'ready', storageFormat: 3 });
    expect(fsSync.readFileSync(path.join(repositoryDir, LOCK), 'utf8')).toBe('ready-fast-path-must-ignore');
  });

  it('B: owned config 写命令普通非零+audit 失败保留原 ProcessExec 与真实 businessError', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const fields = {
      message: 'owned-config-nonzero-message',
      stdout: 'owned-config-nonzero-stdout',
      stderr: 'owned-config-nonzero-stderr',
      output: 'owned-config-nonzero-output',
    };
    const cause = new ProcessExecError({
      message: fields.message, exitCode: 128, stderr: fields.stderr, output: fields.output,
    }) as ProcessExecError & { stdout?: string };
    cause.stdout = fields.stdout;
    const auditError = new Error('owned config diagnostic audit unavailable');
    let auditHits = 0;
    const { audit } = makeAudit();
    const failingAudit = {
      ...audit,
      write: (type: string, ...cols: (string | number)[]) => {
        if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC &&
          cols.some(col => String(col).includes(fields.stderr))) {
          auditHits++;
          throw auditError;
        }
        audit.write(type, ...cols);
      },
    };
    let hits = 0;
    const execute = (async (file: string, args: string[], options: unknown) => {
      if (file === 'git' && hits === 0 && args.includes('config') && args.includes('--local') &&
        !args.includes('--get') && args.includes('user.name') && args.includes('chestnut')) {
        hits++;
        throw cause;
      }
      return realExec(file as 'git', args, options as never);
    }) as typeof realExec;

    const error = await open('create-if-absent', repoFs(), execute, failingAudit)
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure', context: { stage: 'audit', commit: { kind: 'not_applied' } },
    });
    const retained = nestedCauses(error).find(candidate => candidate === cause);
    expect(retained).toBe(cause);
    expect(retained).toMatchObject({ ...fields, exitCode: 128 });
    expect(nestedCauses(error)).toContain(auditError);
    expect(hits).toBe(1);
    expect(auditHits).toBe(1);
    expect(fsSync.existsSync(path.join(repositoryDir, LOCK))).toBe(false);
    expect(descriptor(repositoryDir)).toMatchObject({ state: 'initializing' });
    const diagnosticDir = path.join(repositoryDir, '.git', 'version-store', 'diagnostics');
    const files = fsSync.readdirSync(diagnosticDir).filter(name => name.endsWith('.json'));
    expect(files).toHaveLength(1);
    const diagnostic = JSON.parse(fsSync.readFileSync(path.join(diagnosticDir, files[0]), 'utf8')) as {
      businessError: unknown;
      auditError: { message: string };
      originalStage: string;
      commit: { kind: string };
    };
    expect(diagnostic.businessError).toMatchObject(fields);
    expect(diagnostic.auditError.message).toBe(auditError.message);
    expect(diagnostic).toMatchObject({ originalStage: 'open', commit: { kind: 'not_applied' } });
  });

  it('legacy adoption preserves published version, candidate refs, records and unsaved workspace bytes', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const original = await open();
    const published = await original.readPublished();
    const workspace = await original.begin({ operationId: 'legacy-begin', base: published });
    fsSync.writeFileSync(path.join(workspace.path, 'candidate.txt'), 'candidate bytes\n');
    const candidate = await original.save({
      workspaceId: workspace.id, operationId: 'legacy-save', message: 'legacy candidate',
    });
    fsSync.writeFileSync(path.join(workspace.path, 'unsaved.txt'), 'unsaved workspace bytes\n');
    fsSync.writeFileSync(path.join(repositoryDir, 'live.txt'), 'legacy live tree\n');
    const branch = `refs/version/workspaces/${workspace.id}`;
    expect(git(repositoryDir, 'rev-parse', branch)).toBe(candidate);
    convertOperationsToLegacyFixture(repositoryDir);
    fsSync.rmSync(path.join(repositoryDir, DESCRIPTOR));

    expect(await inspectVersionRepository({ repositoryDir, fs: repoFs() })).toEqual({
      kind: 'incomplete', evidence: ['legacy-adoption-required'],
    });
    await open('existing');
    const identity = descriptor(repositoryDir).repositoryId;
    expect(await original.readPublished()).toBe(published);
    expect(git(repositoryDir, 'rev-parse', branch)).toBe(candidate);
    expect(git(repositoryDir, 'cat-file', '-t', candidate)).toBe('commit');
    expect(fsSync.readFileSync(path.join(workspace.path, 'unsaved.txt'), 'utf8')).toBe('unsaved workspace bytes\n');
    expect(fsSync.readFileSync(path.join(repositoryDir, 'live.txt'), 'utf8')).toBe('legacy live tree\n');
    expect(fsSync.existsSync(path.join(repositoryDir, '.git', 'version-store', 'workspaces', `${workspace.id}.json`))).toBe(true);

    await open('existing');
    expect(descriptor(repositoryDir).repositoryId).toBe(identity);
  });
});
