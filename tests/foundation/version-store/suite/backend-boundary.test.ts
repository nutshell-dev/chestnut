import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  exec as realExec,
  ProcessExecError,
} from '../../../../src/foundation/process-exec/index.js';
import { VersionStoreError } from '../../../../src/foundation/version-store/index.js';
import {
  decodeRefCommands,
  expectRawSignalFailure,
  injectAuditFault,
  injectGitFault,
  makeSignalFailure,
} from './helpers/fault-injection.js';
import { traceGit } from './helpers/git-trace.js';
import {
  createRepositoryLayout,
  openRepository,
  publishedRef,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';
import { beginEdit, publishCandidate, writeFiles } from './helpers/workspace-fixture.js';

const REAL_EXEC = realExec;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function layout(prefix: string): Promise<RepositoryLayout> {
  const value = await createRepositoryLayout(prefix, { durability: 'real' });
  cleanups.push(value.cleanup);
  return value;
}

async function caught(action: () => Promise<unknown>): Promise<unknown> {
  return action().catch((error: unknown) => error);
}

describe('VS-BACKEND-BOUNDARY: channels and original process evidence', () => {
  it('G: successful protocol data consumes stdout only while stderr remains an independent diagnostic', async () => {
    const f = await layout('version-suite-output-channels-');
    const warning = 'warning: unique-channel-pollution\n';
    const trace = traceGit();
    const execute = (async (file: string, args: string[], options: unknown) => {
      const result = await trace.execute(file as 'git', args, options as never);
      return {
        ...result,
        output: result.output + warning,
        stderr: (result.stderr ?? '') + warning,
      };
    }) as typeof realExec;
    const auditHarness = f.createAudit();
    const { store } = await openRepository(f, {
      openMode: 'create-if-absent',
      exec: execute,
      audit: auditHarness.audit,
    });
    const base = await store.readPublished();
    expect(base).toMatch(/^[0-9a-f]{40}$/);
    const bytes = Buffer.from('line1\n\x00binary-ish\ntrail\n', 'utf8');
    const { candidate } = await beginEdit(store, base, 'channels', root => {
      writeFiles(root, { 'skills/a/SKILL.md': bytes });
    });
    const published = await publishCandidate(store, 'channels', candidate, 'skills/a', null);
    expect(published.kind).toBe('published');
    if (published.kind !== 'published') throw new Error('published result required');

    expect(await store.history('skills/a')).toHaveLength(1);
    expect((await store.history('skills/a'))[0]).toMatchObject({
      version: published.version,
      operationId: 'channels-publish',
    });
    expect(await store.history('skills/never')).toEqual([]);
    expect(await store.listPrefixes(published.version)).toContain('skills');
    const destination = path.join(f.root, 'export');
    await store.exportVersion(published.version, 'skills/a', destination);
    expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'))).toEqual(bytes);

    const diagnostics = (await auditHarness.readEvents()).filter(event => event[0] === 'directory_version_backend_diagnostic');
    expect(diagnostics.length).toBeGreaterThan(0);
    expect(diagnostics.some(event => event[2] === `stderr=${warning}`)).toBe(true);
    const revParse = trace.calls.find(call => call.args.includes('rev-parse') && call.stdout !== undefined);
    expect(revParse?.stdout).not.toContain(warning);
  });

  it('D: an actual Git non-zero exit preserves its ProcessExecError and all available channels', async () => {
    const f = await layout('version-suite-real-nonzero-');
    const initial = await openRepository(f, { openMode: 'create-if-absent' });
    const { candidate } = await beginEdit(initial.store, await initial.store.readPublished(), 'real-nonzero', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
    });
    let hits = 0;
    let cause: (ProcessExecError & { stdout?: string }) | undefined;
    const execute = (async (file: string, args: string[], options: unknown) => {
      if (file === 'git' && hits === 0 && args.includes('rev-list')) {
        hits++;
        const failingArgs = [...args];
        failingArgs.splice(failingArgs.indexOf('rev-list') + 1, 0, '--definitely-not-a-version-store-option');
        try {
          await REAL_EXEC(file as 'git', failingArgs, options as never);
        } catch (error) {
          if (!(error instanceof ProcessExecError)) throw error;
          cause = error;
          // This invocation fails during option parsing, before producing stdout.
          cause.stdout = '';
          throw error;
        }
        throw new Error('the modified real Git invocation unexpectedly succeeded');
      }
      return REAL_EXEC(file as 'git', args, options as never);
    }) as typeof realExec;
    const reopened = await openRepository(f, { exec: execute });

    const error = await caught(() => publishCandidate(
      reopened.store,
      'real-nonzero',
      candidate,
      'skills/a',
      null,
    ));
    expect(hits).toBe(1);
    expect(cause).toBeInstanceOf(ProcessExecError);
    if (cause === undefined) throw new Error('real ProcessExecError required');
    expect(cause.exitCode).not.toBe(0);
    expect(cause.stderr).toBeTruthy();
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure',
      cause,
      context: {
        stage: 'observe', operationId: 'real-nonzero-publish', commit: { kind: 'unknown' },
      },
    });
    const evidence = (error as VersionStoreError).context.evidence.join('\n');
    expect(evidence).toContain('stdout=\n');
    expect(evidence).toContain(`stderr=${cause.stderr}`);
    expect(evidence).toContain(`output=${cause.output}`);
  });

  it('D: signal plus exitCode at the real publish CAS is backend_failure/unknown, never busy', async () => {
    const f = await layout('version-suite-signal-cas-');
    const initial = await openRepository(f, { openMode: 'create-if-absent' });
    const { candidate } = await beginEdit(initial.store, await initial.store.readPublished(), 'signal-cas', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
    });
    const before = publishedRef(f.repositoryDir);
    const failure = makeSignalFailure('suite-signal-cas');
    const injected = injectGitFault((args, stdin) => decodeRefCommands(args, stdin).some(command =>
      command.kind === 'update' && command.ref === 'refs/version/published'), { cause: failure.cause });
    const reopened = await openRepository(f, { exec: injected.execute });

    const error = await caught(() => publishCandidate(
      reopened.store,
      'signal-cas',
      candidate,
      'skills/a',
      null,
    ));
    expect(injected.faultHit()).toBe(true);
    expect(error).toMatchObject({
      kind: 'backend_failure',
      cause: failure.cause,
      context: {
        stage: 'publish_commit', operationId: 'signal-cas-publish', commit: { kind: 'unknown' },
      },
    });
    expectRawSignalFailure(error, failure);
    expect(publishedRef(f.repositoryDir)).toBe(before);
    expect((await reopened.readEvents()).filter(event =>
      event[0] === 'snapshot_version_publish_busy' || event[0] === 'snapshot_version_publish_conflict'),
    ).toEqual([]);
  });

  it('D: real output-limit termination stays backend_failure with bounded original evidence', async () => {
    const f = await layout('version-suite-output-limit-');
    const initial = await openRepository(f, { openMode: 'create-if-absent' });
    const { candidate } = await beginEdit(initial.store, await initial.store.readPublished(), 'output-limit', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
    });
    let hits = 0;
    let armed = false;
    let cause: ProcessExecError | undefined;
    const execute = (async (file: string, args: string[], options: unknown) => {
      if (armed && file === 'git' && hits === 0 && args.includes('cat-file') && args.includes('-t')) {
        hits++;
        try {
          await REAL_EXEC(file as 'git', args, {
            ...(options as Record<string, unknown>),
            maxBuffer: 1,
            __testSigkillGraceMs: 1,
          } as never);
        } catch (error) {
          if (!(error instanceof ProcessExecError)) throw error;
          cause = error;
          throw error;
        }
        throw new Error('the real cat-file invocation unexpectedly stayed within one byte');
      }
      return REAL_EXEC(file as 'git', args, options as never);
    }) as typeof realExec;
    const reopened = await openRepository(f, { exec: execute });
    armed = true;

    const error = await caught(() => publishCandidate(
      reopened.store,
      'output-limit',
      candidate,
      'skills/a',
      null,
    ));
    expect(hits).toBe(1);
    expect(cause).toBeInstanceOf(ProcessExecError);
    if (cause === undefined) throw new Error('output-limit ProcessExecError required');
    expect(cause.maxBufferExceeded).toBe(true);
    expect(cause.output.length).toBeLessThanOrEqual(1);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure',
      cause,
      context: {
        stage: 'validate', operationId: 'output-limit-publish', commit: { kind: 'not_applied' },
      },
    });
    const evidence = (error as VersionStoreError).context.evidence.join('\n');
    expect(evidence).toContain('"trigger":"max_buffer"');
    expect(evidence).toContain(`output=${cause.output}`);
  });

  it('D: a spawn-level exception is wrapped once with its original cause and unknown commit', async () => {
    const f = await layout('version-suite-spawn-failure-');
    const initial = await openRepository(f, { openMode: 'create-if-absent' });
    const { candidate } = await beginEdit(initial.store, await initial.store.readPublished(), 'spawn-failure', root => {
      writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
    });
    const spawnError = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' });
    const injected = injectGitFault(args => args.includes('rev-list'), { cause: spawnError });
    const reopened = await openRepository(f, { exec: injected.execute });

    const error = await caught(() => publishCandidate(
      reopened.store,
      'spawn-failure',
      candidate,
      'skills/a',
      null,
    ));
    expect(injected.faultHit()).toBe(true);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'backend_failure',
      cause: spawnError,
      context: {
        stage: 'observe', operationId: 'spawn-failure-publish', commit: { kind: 'unknown' },
      },
    });
  });

  it('D: diagnostic audit and persistence failures retain every cause and do not retry the Git command', async () => {
    const f = await layout('version-suite-diagnostic-dual-failure-');
    await openRepository(f, { openMode: 'create-if-absent' });
    const unique = `diagnostic-${'完整证据'.repeat(500)}-end`;
    const processCause = new ProcessExecError({
      message: 'journal command failed',
      exitCode: 128,
      stderr: `stderr:${unique}`,
      output: `output:${unique}`,
    }) as ProcessExecError & { stdout?: string };
    processCause.stdout = `stdout:${unique}`;
    const auditError = new Error('diagnostic audit unavailable');
    const diskError = new Error('diagnostic disk unavailable');
    const { audit } = f.createAudit();
    const auditFault = injectAuditFault(audit, 'directory_version_backend_diagnostic', auditError);
    const gitFault = injectGitFault(args => args.includes('hash-object'), { cause: processCause });
    const originalWriteAtomic = f.fs.writeAtomic.bind(f.fs);
    let diskHits = 0;
    vi.spyOn(f.fs, 'writeAtomic').mockImplementation(async (relative: string, body: string) => {
      if (relative.startsWith('.git/version-store/diagnostics/')) {
        diskHits++;
        throw diskError;
      }
      return originalWriteAtomic(relative, body);
    });
    const reopened = await openRepository(f, { exec: gitFault.execute, audit: auditFault.audit });

    const base = await reopened.store.readPublished();
    const error = await caught(() => reopened.store.begin({
      operationId: 'diagnostic-dual-begin',
      base,
    }));
    expect(gitFault.faultHit()).toBe(true);
    expect(auditFault.faultHit()).toBe(true);
    expect(diskHits).toBe(1);
    expect(error).toBeInstanceOf(VersionStoreError);
    expect(error).toMatchObject({
      kind: 'persistence_unconfirmed',
      context: {
        stage: 'audit', operationId: 'diagnostic-dual-begin', commit: { kind: 'unknown' },
      },
    });
    const aggregate = (error as VersionStoreError).cause;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect((aggregate as AggregateError).errors).toEqual([processCause, auditError, diskError]);
    expect(gitFault.hits()).toBe(1);
    const diagnosticsDir = path.join(f.repositoryDir, '.git', 'version-store', 'diagnostics');
    expect(fsSync.existsSync(diagnosticsDir)
      ? fsSync.readdirSync(diagnosticsDir).filter(name => name.endsWith('.json'))
      : []).toEqual([]);
  });
});
