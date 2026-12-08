import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'child_process';
import { createHash } from 'crypto';
import * as fsSync from 'fs';
import * as path from 'path';
import { NodeFileSystem } from '../../../src/foundation/fs/node-fs.js';
import * as processExec from '../../../src/foundation/process-exec/index.js';
import {
  inspectVersionRepository,
  VersionStoreError,
} from '../../../src/foundation/version-store/index.js';
import { createGitVersionStore } from '../../../src/foundation/version-store/version-store.js';
import { VERSION_STORE_AUDIT_EVENTS } from '../../../src/foundation/version-store/audit-events.js';
import { makeAudit } from '../../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import {
  deterministicGate,
  expectRawSignalFailure,
  injectGitFaultOnce,
  makeSignalFailure,
} from './operation-test-helper.js';

const GIT_ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' };
const DESCRIPTOR = '.version-store-repository.json';
const realExec = processExec.exec;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

/** Bytes + mtime + directory entries: observation must not even take an optional lock. */
function treeFact(root: string): string {
  if (!fsSync.existsSync(root)) return '<absent>';
  const lines: string[] = [];
  function visit(abs: string, rel: string): void {
    const stat = fsSync.lstatSync(abs);
    if (stat.isDirectory()) {
      lines.push(`d:${rel}:${stat.mtimeMs}`);
      for (const name of fsSync.readdirSync(abs).sort()) visit(path.join(abs, name), `${rel}/${name}`);
    } else if (stat.isSymbolicLink()) {
      lines.push(`l:${rel}:${stat.mtimeMs}:${fsSync.readlinkSync(abs)}`);
    } else {
      const bytes = fsSync.readFileSync(abs);
      lines.push(`f:${rel}:${stat.mtimeMs}:${createHash('sha256').update(bytes).digest('hex')}`);
    }
  }
  visit(root, '.');
  return lines.join('\n');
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

describe('VersionStore neutral repository inspection (Phase 2319 D)', () => {
  let tmpDir: string;
  let repositoryDir: string;

  beforeEach(async () => {
    tmpDir = await createTrackedTempDir('version-repository-inspection-');
    repositoryDir = path.join(tmpDir, 'repo');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await cleanupTempDir(tmpDir);
  });

  function repoFs(dir = repositoryDir): NodeFileSystem {
    return new NodeFileSystem({ baseDir: dir });
  }

  async function makeReady(): Promise<void> {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    await createGitVersionStore({
      repositoryDir,
      workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(),
      audit: makeAudit().audit,
      openMode: 'create-if-absent',
    }, realExec);
  }

  it('absent observation is zero-write and does not create the repository root', async () => {
    const before = treeFact(tmpDir);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() }))
      .resolves.toEqual({ kind: 'absent' });
    expect(treeFact(tmpDir)).toBe(before);
    expect(fsSync.existsSync(repositoryDir)).toBe(false);
  });

  it('ready observation validates real backend facts and leaves bytes/mtime/listing unchanged', async () => {
    await makeReady();
    fsSync.writeFileSync(path.join(repositoryDir, 'payload.txt'), 'ordinary content\n');
    const before = treeFact(repositoryDir);
    const result = await inspectVersionRepository({ repositoryDir, fs: repoFs() });
    expect(result.kind).toBe('ready');
    if (result.kind === 'ready') expect(result.repositoryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('D: ready format 2 requires locator upgrade without rewriting the descriptor', async () => {
    await makeReady();
    const file = path.join(repositoryDir, DESCRIPTOR);
    const ready3 = JSON.parse(fsSync.readFileSync(file, 'utf8')) as Record<string, unknown>;
    expect(ready3).toMatchObject({ state: 'ready', storageFormat: 3 });
    fsSync.writeFileSync(file, JSON.stringify({ ...ready3, storageFormat: 2 }));
    const before = treeFact(repositoryDir);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() })).resolves.toEqual({
      kind: 'incomplete', evidence: ['workspace-locator-upgrade-required'],
    });
    expect(JSON.parse(fsSync.readFileSync(file, 'utf8')))
      .toMatchObject({ state: 'ready', storageFormat: 2 });
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('initializing descriptor and residual lock are incomplete, never absent or repaired', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    fsSync.writeFileSync(path.join(repositoryDir, DESCRIPTOR), JSON.stringify({
      schema: 1, repositoryId: 'stable-id', backend: 'git', state: 'initializing', storageFormat: 1,
    }));
    fsSync.writeFileSync(path.join(repositoryDir, '.version-store-init.lock'), '4242');
    const before = treeFact(repositoryDir);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() }))
      .resolves.toEqual({
        kind: 'incomplete',
        evidence: ['initializing-repository-descriptor', 'initialization-lock-present'],
      });
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('legacy adoption requires the complete old marker/HEAD/published facts', async () => {
    await makeReady();
    fsSync.rmSync(path.join(repositoryDir, DESCRIPTOR));
    const before = treeFact(repositoryDir);
    const result = await inspectVersionRepository({ repositoryDir, fs: repoFs() });
    expect(result).toEqual({ kind: 'incomplete', evidence: ['legacy-adoption-required'] });
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('foreign ordinary Git and external .git pointers are incompatible and byte-for-byte preserved', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    git(repositoryDir, 'init');
    fsSync.writeFileSync(path.join(repositoryDir, 'ordinary.txt'), 'not a version store\n');
    const foreignBefore = treeFact(repositoryDir);
    const foreign = await inspectVersionRepository({ repositoryDir, fs: repoFs() });
    expect(foreign.kind).toBe('incompatible');
    expect(treeFact(repositoryDir)).toBe(foreignBefore);
    expect(fsSync.existsSync(path.join(repositoryDir, '.git', 'config'))).toBe(true);
    expect(fsSync.readFileSync(path.join(repositoryDir, '.git', 'config'), 'utf8'))
      .not.toContain('chestnut.versionstore');

    const pointerDir = path.join(tmpDir, 'pointer');
    fsSync.mkdirSync(pointerDir, { recursive: true });
    fsSync.writeFileSync(path.join(pointerDir, '.git'), `gitdir: ${path.join(repositoryDir, '.git')}\n`);
    const pointerBefore = treeFact(tmpDir);
    const pointer = await inspectVersionRepository({ repositoryDir: pointerDir, fs: repoFs(pointerDir) });
    expect(pointer.kind).toBe('incompatible');
    expect(treeFact(tmpDir)).toBe(pointerBefore);
  });

  it('unknown schema/backend/storageFormat and malformed owner metadata refuse observation writes', async () => {
    for (const [name, descriptor] of [
      ['schema', { schema: 2, repositoryId: 'x', backend: 'git', state: 'ready', storageFormat: 1 }],
      ['backend', { schema: 1, repositoryId: 'x', backend: 'other', state: 'ready', storageFormat: 1 }],
      ['format', { schema: 1, repositoryId: 'x', backend: 'git', state: 'ready', storageFormat: 4 }],
    ] as const) {
      const dir = path.join(tmpDir, name);
      fsSync.mkdirSync(dir, { recursive: true });
      fsSync.writeFileSync(path.join(dir, DESCRIPTOR), JSON.stringify(descriptor));
      const before = treeFact(dir);
      const result = await inspectVersionRepository({ repositoryDir: dir, fs: repoFs(dir) });
      expect(result.kind).toBe('incompatible');
      expect(treeFact(dir)).toBe(before);
    }
  });

  it('coordinate mismatch is incompatible and read failures stay observation_failed', async () => {
    fsSync.mkdirSync(repositoryDir, { recursive: true });
    const other = path.join(tmpDir, 'other');
    const mismatch = await inspectVersionRepository({ repositoryDir, fs: repoFs(other) });
    expect(mismatch.kind).toBe('incompatible');

    fsSync.mkdirSync(path.join(repositoryDir, DESCRIPTOR));
    const before = treeFact(repositoryDir);
    const error = await inspectVersionRepository({ repositoryDir, fs: repoFs() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect((error as VersionStoreError).kind).toBe('observation_failed');
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('K: factory 准入前 observationGit rev-parse 成功 warning 进入 audit-only', async () => {
    await makeReady();
    const warning = 'warning: observation-rev-parse-factory-unique\n';
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('rev-parse') && args.includes('--git-dir'), gate, { warning },
    );
    const { audit, events } = makeAudit();

    const pending = createGitVersionStore({
      repositoryDir,
      workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(),
      audit,
      openMode: 'create-if-absent',
    }, injected.execute);
    try { await gate.entered; } finally { gate.release(); }
    await expect(pending).resolves.toBeDefined();

    expect(injected.hits()).toBe(1);
    expect(events.some(event => event[0] === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC &&
      event[2] === `stderr=${warning}`)).toBe(true);
  });

  it('K: public inspect 的 observationGit rev-parse warning 抛原文且零写', async () => {
    await makeReady();
    const warning = 'warning: observation-rev-parse-public-unique\n';
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('rev-parse') && args.includes('--git-dir'), gate, { warning },
    );
    vi.spyOn(processExec, 'exec').mockImplementation(injected.execute);
    const before = treeFact(repositoryDir);

    const pending = inspectVersionRepository({ repositoryDir, fs: repoFs() }).catch((cause: unknown) => cause);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toMatchObject({
      kind: 'observation_failed',
      context: { stage: 'observe', commit: { kind: 'unknown' } },
    });
    expect((error as VersionStoreError).context.evidence).toContain(`stderr=${warning}`);
    expect(injected.hits()).toBe(1);
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('K: 准入前 warning+audit 双失败保留两原因，库哈希不变且不创建 diagnostics', async () => {
    await makeReady();
    const warning = 'warning: pre-admission-dual-failure-unique\n';
    const auditError = new Error('pre-admission audit unavailable');
    const { audit } = makeAudit();
    const failingAudit = {
      ...audit,
      write: (type: string, ...cols: (string | number)[]) => {
        if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC) throw auditError;
        audit.write(type, ...cols);
      },
    };
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('rev-parse') && args.includes('--git-dir'), gate, { warning },
    );
    const before = treeFact(repositoryDir);

    const pending = createGitVersionStore({
      repositoryDir,
      workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(),
      audit: failingAudit,
      openMode: 'create-if-absent',
    }, injected.execute).catch((cause: unknown) => cause);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toMatchObject({
      kind: 'observation_failed',
      context: { stage: 'open', commit: { kind: 'unknown' } },
    });
    expect((error as VersionStoreError).context.evidence).toContain(`stderr=${warning}`);
    const cause = (error as VersionStoreError).cause;
    expect(cause).toBeInstanceOf(AggregateError);
    const reasons = (cause as AggregateError).errors as unknown[];
    expect(reasons).toHaveLength(2);
    expect(reasons[0]).toBeInstanceOf(VersionStoreError);
    expect((reasons[0] as VersionStoreError).context.evidence).toContain(`stderr=${warning}`);
    expect(reasons[1]).toBe(auditError);
    expect(injected.hits()).toBe(1);
    expect(treeFact(repositoryDir)).toBe(before);
    expect(fsSync.existsSync(path.join(repositoryDir, '.git', 'version-store', 'diagnostics'))).toBe(false);
  });

  it('B: observationGit config 普通非零+audit 失败保留原 ProcessExec 两原因且零写', async () => {
    await makeReady();
    fsSync.unlinkSync(path.join(repositoryDir, DESCRIPTOR));
    const fields = {
      message: 'observation-config-nonzero-message',
      stdout: 'observation-config-nonzero-stdout',
      stderr: 'observation-config-nonzero-stderr',
      output: 'observation-config-nonzero-output',
    };
    const cause = new processExec.ProcessExecError({
      message: fields.message, exitCode: 128, stderr: fields.stderr, output: fields.output,
    }) as processExec.ProcessExecError & { stdout?: string };
    cause.stdout = fields.stdout;
    const auditError = new Error('observation config diagnostic audit unavailable');
    let auditHits = 0;
    const { audit } = makeAudit();
    const failingAudit = {
      ...audit,
      write: (type: string, ...cols: (string | number)[]) => {
        if (type === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC) {
          auditHits++;
          throw auditError;
        }
        audit.write(type, ...cols);
      },
    };
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('config') && args.includes('--get') && args.includes('chestnut.versionstore'), gate, { cause },
    );
    const before = treeFact(repositoryDir);

    const pending = createGitVersionStore({
      repositoryDir,
      workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(),
      audit: failingAudit,
      openMode: 'create-if-absent',
    }, injected.execute).catch((caught: unknown) => caught);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'observation_failed', context: { stage: 'open', commit: { kind: 'unknown' } },
    });
    const aggregate = (error as VersionStoreError).cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect((aggregate as AggregateError).errors).toHaveLength(2);
    const retained = nestedCauses(error).find(candidate => candidate === cause);
    expect(retained).toBe(cause);
    expect(retained).toMatchObject({ ...fields, exitCode: 128 });
    expect(nestedCauses(error)).toContain(auditError);
    expect(injected.hits()).toBe(1);
    expect(auditHits).toBe(1);
    expect(treeFact(repositoryDir)).toBe(before);
    expect(fsSync.existsSync(path.join(repositoryDir, '.git', 'version-store', 'diagnostics'))).toBe(false);
  });

  it.each(['config', 'published', 'objectType'] as const)(
    'K: repository %s 普通非零保留原因与诊断，绝不吞成配置缺席或无效事实',
    async pathUnderTest => {
      await makeReady();
      if (pathUnderTest === 'config') fsSync.unlinkSync(path.join(repositoryDir, DESCRIPTOR));
      const diagnostic = `repository-${pathUnderTest}-nonzero-diagnostic`;
      const cause = new processExec.ProcessExecError({
        message: `injected ${pathUnderTest} failure`,
        exitCode: 128,
        output: `output:${diagnostic}`,
        stderr: `stderr:${diagnostic}`,
      }) as processExec.ProcessExecError & { stdout?: string };
      cause.stdout = `stdout:${diagnostic}`;
      const gate = deterministicGate();
      const injected = injectGitFaultOnce(args => {
        if (pathUnderTest === 'config') return args.includes('config') && args.includes('--get') && args.includes('chestnut.versionstore');
        if (pathUnderTest === 'published') {
          return args.includes('rev-parse') && args.includes('refs/version/published');
        }
        return args.includes('cat-file');
      }, gate, { cause });
      const { audit, events } = makeAudit();
      const before = treeFact(repositoryDir);

      const pending = createGitVersionStore({
        repositoryDir,
        workspaceParent: path.join(tmpDir, 'workspaces'),
        fs: repoFs(),
        audit,
        openMode: 'create-if-absent',
      }, injected.execute).catch((error: unknown) => error);
      try { await gate.entered; } finally { gate.release(); }
      const error = await pending;

      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({ kind: 'observation_failed', cause });
      const evidence = (error as VersionStoreError).context.evidence.join('\n');
      expect(evidence).toContain('exitCode=128');
      expect(evidence).toContain(`stdout=stdout:${diagnostic}`);
      expect(evidence).toContain(`stderr=stderr:${diagnostic}`);
      expect(evidence).toContain(`output=output:${diagnostic}`);
      expect(events.some(event => event[0] === VERSION_STORE_AUDIT_EVENTS.BACKEND_DIAGNOSTIC &&
        event[2] === `stderr=stderr:${diagnostic}`)).toBe(true);
      expect(injected.hits()).toBe(1);
      expect(treeFact(repositoryDir)).toBe(before);
    },
  );

  it('E: ready inspect and subsequent open each make zero extra config queries', async () => {
    await makeReady();
    const calls: string[][] = [];
    const execute: typeof realExec = async (file, args, options) => {
      calls.push([...args]);
      return realExec(file, args, options);
    };
    vi.spyOn(processExec, 'exec').mockImplementation(execute);
    const before = treeFact(repositoryDir);

    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() })).resolves.toMatchObject({ kind: 'ready' });
    await expect(createGitVersionStore({
      repositoryDir, workspaceParent: path.join(tmpDir, 'workspaces'), fs: repoFs(),
      audit: makeAudit().audit, openMode: 'existing',
    }, execute)).resolves.toBeDefined();

    expect(calls.filter(args => args.includes('config'))).toEqual([]);
    expect(calls.filter(args => args.includes('for-each-ref'))).toEqual([]);
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it.each(['signal', 'max-buffer', 'whitespace-exit1'] as const)(
    'C: config %s is never treated as an absent key set',
    async variant => {
      await makeReady();
      fsSync.unlinkSync(path.join(repositoryDir, DESCRIPTOR));
      const failure = makeSignalFailure(`observation-config-${variant}`);
      const cause = variant === 'signal'
        ? failure.cause
        : variant === 'max-buffer'
          ? Object.assign(new processExec.ProcessExecError({
              message: 'observation config output truncated', output: 'truncated', exitCode: 1,
            }), { maxBufferExceeded: true })
          : new processExec.ProcessExecError({
              message: 'whitespace config diagnostic', output: ' \n', stderr: ' \n', exitCode: 1,
            });
      const gate = deterministicGate();
      const injected = injectGitFaultOnce(
        args => args.includes('config') && args.includes('--get') && args.includes('chestnut.versionstore'), gate, { cause },
      );
      vi.spyOn(processExec, 'exec').mockImplementation(injected.execute);
      const before = treeFact(repositoryDir);

      const pending = inspectVersionRepository({ repositoryDir, fs: repoFs() }).catch((caught: unknown) => caught);
      try { await gate.entered; } finally { gate.release(); }
      const error = await pending;

      expect(error).toMatchObject({ kind: 'observation_failed', cause });
      expect(injected.hits()).toBe(1);
      expect(treeFact(repositoryDir)).toBe(before);
    },
  );

  it('K: observationGit signal+exitCode 保留完整 stdout/stderr/output 且只读零写', async () => {
    await makeReady();
    const failure = makeSignalFailure('observation-wrapper-signal');
    const gate = deterministicGate();
    const injected = injectGitFaultOnce(
      args => args.includes('rev-parse') && args.includes('--git-dir'), gate, { cause: failure.cause },
    );
    vi.spyOn(processExec, 'exec').mockImplementation(injected.execute);
    const before = treeFact(repositoryDir);

    const pending = inspectVersionRepository({ repositoryDir, fs: repoFs() }).catch((cause: unknown) => cause);
    try { await gate.entered; } finally { gate.release(); }
    const error = await pending;

    expect(error).toMatchObject({ kind: 'observation_failed', context: { stage: 'observe' } });
    expectRawSignalFailure(error, failure);
    expect(injected.hits()).toBe(1);
    expect(treeFact(repositoryDir)).toBe(before);
  });
  it.each([
    ['user.name', 'other-user'], ['user.email', 'other@example.invalid'],
    ['core.fsync', 'none'], ['core.fsyncMethod', 'writeout-only'],
  ])('D: stored %s is a preference, not a ready admission gate', async (key, value) => {
    await makeReady();
    git(repositoryDir, 'config', '--local', key, value);
    const before = treeFact(repositoryDir);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() })).resolves.toMatchObject({ kind: 'ready' });
    await expect(createGitVersionStore({ repositoryDir, workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(), audit: makeAudit().audit, openMode: 'existing' }, realExec)).resolves.toBeDefined();
    expect(treeFact(repositoryDir)).toBe(before);
    git(repositoryDir, 'config', '--local', '--unset', key);
    const missing = treeFact(repositoryDir);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() })).resolves.toMatchObject({ kind: 'ready' });
    await expect(createGitVersionStore({ repositoryDir, workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(), audit: makeAudit().audit, openMode: 'existing' }, realExec)).resolves.toBeDefined();
    expect(treeFact(repositoryDir)).toBe(missing);
  });

  it.each(['duplicates', 'large-superseded-value'] as const)(
    'D: %s does not expand repository observation output', async variant => {
      await makeReady();
      const config = path.join(repositoryDir, '.git', 'config');
      fsSync.appendFileSync(config, variant === 'duplicates'
        ? '\n[user]\n' + ' name=chestnut\n'.repeat(60_000)
        : '\n[user]\n name=' + 'x'.repeat(1_100_000) + '\n name=chestnut\n');
      const before = treeFact(repositoryDir);
      await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() })).resolves.toMatchObject({ kind: 'ready' });
      await expect(createGitVersionStore({ repositoryDir, workspaceParent: path.join(tmpDir, 'workspaces'),
        fs: repoFs(), audit: makeAudit().audit, openMode: 'existing' }, realExec)).resolves.toBeDefined();
      expect(treeFact(repositoryDir)).toBe(before);
    },
  );

  it.each([
    ['absent', '', false],
    ['valid', '[chestnut]\n versionstore=1918\n', true],
    ['duplicate', '[chestnut]\n versionstore=old\n versionstore=1918\n', true],
    ['empty', '[chestnut]\n versionstore=\n', false],
    ['valueless', '[chestnut]\n versionstore\n', false],
    ['case', '[CHESTNUT]\n VersionStore=1918\n', true],
    ['multiline', '[chestnut]\n versionstore="1918\\nother"\n', false],
    ['include', '[include]\n path=../../included-marker\n', false],
  ] as const)('D: legacy marker %s retains local last-value semantics', async (_name, extra, accepted) => {
    await makeReady();
    fsSync.unlinkSync(path.join(repositoryDir, DESCRIPTOR));
    git(repositoryDir, 'config', '--local', '--unset-all', 'chestnut.versionstore');
    fsSync.writeFileSync(path.join(tmpDir, 'included-marker'), '[chestnut]\n versionstore=1918\n');
    fsSync.appendFileSync(path.join(repositoryDir, '.git', 'config'), '\n' + extra);
    const oracle = spawnSync('git', ['--git-dir', path.join(repositoryDir, '.git'),
      'config', '--local', '--get', 'chestnut.versionstore'], { cwd: repositoryDir, env: GIT_ENV, encoding: 'utf8' });
    expect(oracle.status === 0 && oracle.stdout.trim() === '1918').toBe(accepted);
    const before = treeFact(repositoryDir);
    const calls: string[][] = [];
    vi.spyOn(processExec, 'exec').mockImplementation(async (file, args, options) => {
      calls.push([...args]); return realExec(file, args, options);
    });
    const result = await inspectVersionRepository({ repositoryDir, fs: repoFs() });
    expect(result.kind).toBe(accepted ? 'incomplete' : 'incompatible');
    if (accepted) expect(result).toMatchObject({ evidence: ['legacy-adoption-required'] });
    expect(calls.filter(args => args.includes('config'))).toHaveLength(1);
    expect(treeFact(repositoryDir)).toBe(before);
  });

  it('D: malformed Git config remains an observed failure with zero writes', async () => {
    await makeReady();
    fsSync.appendFileSync(path.join(repositoryDir, '.git', 'config'), '\n[broken\n');
    const before = treeFact(repositoryDir);
    const error = await inspectVersionRepository({ repositoryDir, fs: repoFs() }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({ kind: 'observation_failed' });
    expect(nestedCauses(error).some(cause => cause instanceof processExec.ProcessExecError)).toBe(true);
    for (const openMode of ['existing', 'create-if-absent'] as const) {
      await expect(createGitVersionStore({ repositoryDir, workspaceParent: path.join(tmpDir, 'workspaces'),
        fs: repoFs(), audit: makeAudit().audit, openMode }, realExec)).rejects.toBeInstanceOf(VersionStoreError);
      expect(treeFact(repositoryDir)).toBe(before);
    }
  });
  it.each(['missing-marker', 'wrong-marker'] as const)(
    'E: complete ready descriptor with %s needs no marker query and is not rewritten', async variant => {
      await makeReady();
      if (variant === 'missing-marker') git(repositoryDir, 'config', '--local', '--unset', 'chestnut.versionstore');
      else git(repositoryDir, 'config', '--local', 'chestnut.versionstore', 'other');
      const before = treeFact(repositoryDir);
      const calls: string[][] = [];
      const execute: typeof realExec = async (file, args, options) => {
        calls.push([...args]); return realExec(file, args, options);
      };
      vi.spyOn(processExec, 'exec').mockImplementation(execute);
      await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() })).resolves.toMatchObject({ kind: 'ready' });
      await expect(createGitVersionStore({ repositoryDir, workspaceParent: path.join(tmpDir, 'workspaces'),
        fs: repoFs(), audit: makeAudit().audit, openMode: 'existing' }, execute)).resolves.toBeDefined();
      expect(calls.filter(args => args.includes('config'))).toEqual([]);
      expect(treeFact(repositoryDir)).toBe(before);
    },
  );

  it('E: partial descriptor with a valid marker cannot enter legacy adoption', async () => {
    await makeReady();
    fsSync.writeFileSync(path.join(repositoryDir, DESCRIPTOR), JSON.stringify({ schema: 1, backend: 'git' }));
    const before = treeFact(repositoryDir);
    const calls: string[][] = [];
    const execute: typeof realExec = async (file, args, options) => {
      calls.push([...args]); return realExec(file, args, options);
    };
    vi.spyOn(processExec, 'exec').mockImplementation(execute);
    await expect(inspectVersionRepository({ repositoryDir, fs: repoFs() }))
      .resolves.toMatchObject({ kind: 'incomplete', evidence: ['partial-repository-descriptor'] });
    await expect(createGitVersionStore({ repositoryDir, workspaceParent: path.join(tmpDir, 'workspaces'),
      fs: repoFs(), audit: makeAudit().audit, openMode: 'existing' }, execute))
      .rejects.toMatchObject({ kind: 'repository_incompatible' });
    expect(calls.filter(args => args.includes('config'))).toEqual([]);
    expect(treeFact(repositoryDir)).toBe(before);
  });
});
