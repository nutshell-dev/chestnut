import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  exec as realExec,
  ProcessExecError,
} from '../../../../src/foundation/process-exec/index.js';
import {
  VersionStoreError,
  type PublishInput,
  type VersionId,
} from '../../../../src/foundation/version-store/index.js';
import { createBarrier } from './helpers/barrier.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import { decodeRefCommands, injectGitFault } from './helpers/fault-injection.js';
import { git } from './helpers/git-trace.js';
import {
  createRepositoryFixture,
  type RepositoryFixture,
} from './helpers/repository-fixture.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';

const REAL_EXEC = realExec;
const PREFIX = 'skills/a';
const FILE = `${PREFIX}/SKILL.md`;
const PUBLISHED = 'refs/version/published';
const OPERATIONS = 'refs/version/operations/';

async function withRepository(
  prefix: string,
  run: (fixture: RepositoryFixture) => Promise<void>,
): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

function input(operationId: string, candidate: VersionId): PublishInput {
  return {
    operationId,
    candidate,
    prefix: PREFIX,
    expectedPathRevision: null,
    metadata: `metadata:${operationId}`,
  };
}

function updates(
  args: readonly string[],
  stdin: string | undefined,
  ref: string,
): boolean {
  return decodeRefCommands(args, stdin).some(command =>
    command.kind === 'update' && command.ref === ref);
}

function operationUpdate(args: readonly string[], stdin?: string): boolean {
  return decodeRefCommands(args, stdin).some(command =>
    command.kind === 'update' && command.ref.startsWith(OPERATIONS));
}

describe('VS-PUBLICATION-COORDINATION', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('uses real old-value publication and terminal guards without a self-lock', async () => {
    await withRepository('coordination-old-value-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'guarded', root => {
        writeFiles(root, { [FILE]: 'published\n' });
      });
      const request = input('guarded-publish', candidate);
      const transactions: Array<ReturnType<typeof decodeRefCommands>> = [];
      let armed = false;
      const exec: typeof realExec = async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (armed && file === 'git') {
          const commands = decodeRefCommands(args, stdin);
          if (commands.length > 0) transactions.push(commands);
        }
        return REAL_EXEC(file, args, options);
      };
      const publishing = await f.reopen({ exec });
      vi.restoreAllMocks();
      armed = true;
      const result = await publishing.publish(request);
      expect(result.kind).toBe('published');
      if (result.kind !== 'published') throw new Error('publication must succeed');

      const publicationIndex = transactions.findIndex(commands => commands.some(command =>
        command.kind === 'update' && command.ref === PUBLISHED));
      expect(publicationIndex).toBeGreaterThanOrEqual(0);
      const publication = transactions[publicationIndex];
      const publicationUpdate = publication.find(command =>
        command.kind === 'update' && command.ref === PUBLISHED);
      const publicationGuard = publication.find(command =>
        command.kind === 'verify' && command.ref.startsWith(OPERATIONS));
      expect(publicationUpdate).toMatchObject({
        kind: 'update', ref: PUBLISHED, expected: base, next: result.version,
      });
      expect(publicationGuard?.kind).toBe('verify');

      const attemptWrite = transactions.slice(0, publicationIndex)
        .flatMap(commands => commands)
        .filter(command => command.kind === 'update' && command.ref.startsWith(OPERATIONS))
        .at(-1);
      expect(attemptWrite).toMatchObject({
        kind: 'update',
        ref: publicationGuard?.ref,
        next: publicationGuard?.expected,
      });

      const terminal = transactions.slice(publicationIndex + 1).find(commands =>
        commands.some(command => command.kind === 'update' && command.ref === publicationGuard?.ref)
        && commands.some(command => command.kind === 'verify' && command.ref === PUBLISHED));
      expect(terminal).toBeDefined();
      expect(terminal?.find(command => command.kind === 'verify' && command.ref === PUBLISHED))
        .toMatchObject({ expected: result.version });
      const terminalUpdate = terminal?.find(command =>
        command.kind === 'update' && command.ref === publicationGuard?.ref);
      expect(terminalUpdate).toMatchObject({ expected: publicationGuard?.expected });

      expect(git(f.repositoryDir, 'rev-parse', PUBLISHED)).toBe(result.version);
      expect(git(f.repositoryDir, 'rev-parse', publicationGuard!.ref)).toBe(terminalUpdate!.next);
      expect(git(f.repositoryDir, 'show', `${result.version}:${FILE}`)).toBe('published');
    });
  });

  it('serializes twin writers through the real operation CAS and applies only one publication', async () => {
    await withRepository('coordination-twin-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'twin', root => {
        writeFiles(root, { [FILE]: 'twin\n' });
      });
      const request = input('twin-publish', candidate);
      const barrier = createBarrier();
      let armed = false;
      let operationWrites = 0;
      let publishedCas = 0;
      const injection = injectGitFault(
        (args, stdin) => armed && operationUpdate(args, stdin) && operationWrites === 2,
        { warning: '' },
        barrier,
      );
      const exec: typeof realExec = async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (armed && file === 'git') {
          if (operationUpdate(args, stdin)) operationWrites++;
          if (updates(args, stdin, PUBLISHED)) publishedCas++;
        }
        return armed
          ? injection.execute(file, args, options)
          : REAL_EXEC(file, args, options);
      };
      const first = await f.reopen({ exec });
      vi.restoreAllMocks();
      armed = true;
      const pendingFirst = first.publish(request);
      try {
        await barrier.waitUntilReached();
        const secondResult = await f.store.publish(request);
        expect(secondResult.kind).toBe('published');
        if (secondResult.kind !== 'published') throw new Error('second writer must publish');
        barrier.release();
        const firstResult = await pendingFirst;

        barrier.assertReached();
        expect(injection.faultHit()).toBe(true);
        expect(firstResult).toEqual(secondResult);
        expect(operationWrites).toBe(2);
        expect(publishedCas).toBe(0);
        const head = await f.store.readPublished();
        expect(head).toBe(secondResult.version);
        expect(git(f.repositoryDir, 'rev-list', '--count', `${base}..${head}`)).toBe('1');
        expect(git(f.repositoryDir, 'show', `${head}:${FILE}`)).toBe('twin');
        expect(await f.store.inspectOperation(request.operationId)).toMatchObject({
          kind: 'publish', status: 'completed', result: secondResult,
        });
      } finally {
        if (barrier.reached()) barrier.release();
        await Promise.allSettled([pendingFirst]);
      }
    });
  });

  it('classifies a real terminal operation lock as bounded busy and resumes without a semantic conflict', async () => {
    await withRepository('coordination-operation-lock-', async f => {
      const base = f.published;
      const workspace = await f.store.begin({ operationId: 'lock-nochange-begin', base });
      const candidate = await f.store.save({
        workspaceId: workspace.id,
        operationId: 'lock-nochange-save',
        message: 'no change',
      });
      const request = input('operation-lock-publish', candidate);
      let armed = false;
      let operationWrites = 0;
      let terminalLockHits = 0;
      let publishedCas = 0;
      const lockPath = { value: '' };
      const exec: typeof realExec = async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (armed && file === 'git') {
          if (updates(args, stdin, PUBLISHED)) publishedCas++;
          if (operationUpdate(args, stdin)) {
            operationWrites++;
            if (operationWrites >= 2) {
              const ref = decodeRefCommands(args, stdin).find(command =>
                command.kind === 'update' && command.ref.startsWith(OPERATIONS))!.ref;
              lockPath.value = path.join(f.repositoryDir, '.git', ...`${ref}.lock`.split('/'));
              fsSync.writeFileSync(lockPath.value, 'held terminal operation lock\n');
              terminalLockHits++;
            }
          }
        }
        return REAL_EXEC(file, args, options);
      };
      const locking = await f.reopen({ exec });
      vi.restoreAllMocks();
      armed = true;
      try {
        const busy = await locking.publish(request);
        expect(busy).toEqual({ kind: 'busy', operationId: request.operationId });
        expect(operationWrites).toBe(4);
        expect(terminalLockHits).toBe(3);
        expect(publishedCas).toBe(0);
        expect(await f.store.readPublished()).toBe(base);
        expect(await f.store.inspectOperation(request.operationId)).toMatchObject({
          kind: 'publish', status: 'prepared', result: undefined,
        });
        expect(f.events.some(([type]) => type === 'snapshot_version_publish_conflict')).toBe(false);
      } finally {
        armed = false;
        if (lockPath.value !== '') fsSync.rmSync(lockPath.value, { force: true });
      }

      await expect(locking.publish(request)).resolves.toEqual({
        kind: 'published', version: base,
      });
      expect(await f.store.inspectOperation(request.operationId)).toMatchObject({
        kind: 'publish', status: 'completed', result: { kind: 'published', version: base },
      });
    });
  });

  it('retains both the unknown publication CAS cause and failed ancestor observation', async () => {
    await withRepository('coordination-dual-failure-', async f => {
      const base = f.published;
      const { candidate } = await beginEdit(f.store, base, 'dual-failure', root => {
        writeFiles(root, { [FILE]: 'candidate\n' });
      });
      const request = input('dual-failure-publish', candidate);
      const original = new ProcessExecError({
        message: 'signal after possible CAS',
        output: 'signal after possible CAS',
        exitCode: 1,
        signal: 'SIGTERM',
      });
      const observation = new ProcessExecError({
        message: 'bad object during reconciliation',
        output: 'fatal: bad object',
        exitCode: 128,
      });
      let armed = false;
      let casHits = 0;
      let ancestorHits = 0;
      const exec: typeof realExec = async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (armed && file === 'git') {
          if (updates(args, stdin, PUBLISHED) && casHits === 0) {
            casHits++;
            throw original;
          }
          if (args.includes('merge-base') && args.includes('--is-ancestor')
              && args.at(-1) === base && ancestorHits === 0) {
            ancestorHits++;
            throw observation;
          }
        }
        return REAL_EXEC(file, args, options);
      };
      const failing = await f.reopen({ exec });
      vi.restoreAllMocks();
      armed = true;
      const outcome = await failing.publish(request).catch((caught: unknown) => caught);

      expect(casHits).toBe(1);
      expect(ancestorHits).toBe(1);
      expect(outcome).toBeInstanceOf(VersionStoreError);
      if (!(outcome instanceof VersionStoreError)) {
        throw new Error('dual failure must retain a typed VersionStoreError');
      }
      expect(outcome).toMatchObject({
        kind: 'observation_failed',
        context: {
          operationId: request.operationId,
          commit: { kind: 'unknown' },
        },
      });
      expect(outcome.cause).toBeInstanceOf(AggregateError);
      if (!(outcome.cause instanceof AggregateError)) {
        throw new Error('dual failure must retain an AggregateError');
      }
      expect(outcome.cause.errors).toHaveLength(2);
      const [commitFailure, observationFailure] = outcome.cause.errors as unknown[];
      expect(commitFailure).toBeInstanceOf(VersionStoreError);
      expect(observationFailure).toBeInstanceOf(VersionStoreError);
      expect((commitFailure as VersionStoreError).cause).toBe(original);
      expect((observationFailure as VersionStoreError).cause).toBe(observation);
      expect(await f.store.readPublished()).toBe(base);
      expect(await f.store.inspectOperation(request.operationId)).toMatchObject({
        kind: 'publish', status: 'prepared', result: undefined,
      });
      expect(git(f.repositoryDir, 'show', `${candidate}:${FILE}`)).toBe('candidate');
    });
  });
});
