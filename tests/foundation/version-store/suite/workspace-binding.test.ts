import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import { createRepositoryFixture, treeFact } from './helpers/repository-fixture.js';
import { createBarrier } from './helpers/barrier.js';
import { decodeRefCommands } from './helpers/fault-injection.js';
import { git } from './helpers/git-trace.js';

const REAL_EXEC = realExec;

function traceGit(): {
  execute: typeof realExec;
  calls: Array<{ args: readonly string[] }>;
  hits: (predicate: (args: readonly string[]) => boolean) => number;
} {
  const calls: Array<{ args: readonly string[] }> = [];
  const execute = (async (file: string, args: string[], options: unknown) => {
    if (file === 'git') calls.push({ args: [...args] });
    return REAL_EXEC(file as 'git', args, options as never);
  }) as typeof realExec;
  return { execute, calls, hits: predicate => calls.filter(call => predicate(call.args)).length };
}

function operationRef(operationId: string): string {
  return `refs/version/operations/${createHash('sha256').update(operationId).digest('hex')}`;
}

function workspaceIdFor(operationId: string): string {
  return `ws-${createHash('sha256').update(`begin:${operationId}`).digest('hex').slice(0, 24)}`;
}

function workspaceLocator(workspaceId: string): string {
  return `refs/version/workspace-records/${workspaceId}`;
}

function isLocatorUpdate(args: readonly string[], stdin: string | undefined, locator: string): boolean {
  return decodeRefCommands(args, stdin).some(command =>
    command.kind === 'update' && command.ref === locator);
}

/** WORKSPACE-BINDING: confirmation precedes the private locator and all binding checks. */
describe('Phase2333 A2 WORKSPACE-BINDING', () => {
  let fixture: Awaited<ReturnType<typeof createRepositoryFixture>>;

  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'phase2333-workspace-binding-', durability: 'real' });
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  it('does not expose a locator when ready-record confirmation fails, then resumes the same binding', async () => {
    const operationId = 'confirmation-before-locator';
    const workspaceId = workspaceIdFor(operationId);
    const locator = workspaceLocator(workspaceId);
    const refPath = path.join('.git', ...operationRef(operationId).split('/'));
    const cause = Object.assign(new Error('injected ready-record fsync failure'), { code: 'EIO' });
    const state = { enabled: false, hits: 0 };
    const target = new NodeFileSystem({ baseDir: fixture.repositoryDir });
    const observed = new Proxy(target, {
      get(object, property, receiver) {
        if (property === 'syncSync') {
          return (relativePath: string): void => {
            if (state.enabled && relativePath === refPath) {
              state.hits++;
              throw cause;
            }
            object.syncSync(relativePath);
          };
        }
        const value = Reflect.get(object, property, receiver) as unknown;
        return typeof value === 'function' ? value.bind(object) : value;
      },
    });
    const execute: typeof realExec = async (file, args, options) => {
      for (const command of decodeRefCommands(args, options?.stdin)) {
        if (command.kind !== 'update' || command.ref !== operationRef(operationId) ||
            command.next === undefined) continue;
        const record = JSON.parse(git(
          fixture.repositoryDir, 'cat-file', 'blob', `${command.next}:record.json`,
        )) as { kind?: string; state?: string };
        if (record.kind === 'begin' && record.state === 'ready') state.enabled = true;
      }
      return REAL_EXEC(file, args, options);
    };
    const store = await fixture.reopen({ exec: execute, fs: observed });
    await expect(store.begin({ operationId, base: fixture.published })).rejects.toMatchObject({
      kind: 'persistence_unconfirmed', cause, context: { operationId },
    });
    expect(state.hits).toBe(1);
    expect(git(fixture.repositoryDir, 'for-each-ref', '--format=%(refname)', locator)).toBe('');

    state.enabled = false;
    const recovered = await (await fixture.reopen()).begin({ operationId, base: fixture.published });
    expect(recovered.id).toBe(workspaceId);
    const canonical = git(fixture.repositoryDir, 'rev-parse', operationRef(operationId));
    expect(git(fixture.repositoryDir, 'rev-parse', locator)).toBe(canonical);
    await expect((await fixture.reopen()).inspectOperation(operationId)).resolves.toMatchObject({
      kind: 'workspace', operationId, workspaceId, path: recovered.path,
    });
  });

  it('rejects a locator pointing at another legal creation and never overwrites it', async () => {
    const operationId = 'bound-target';
    const target = await fixture.store.begin({ operationId, base: fixture.published });
    await fixture.store.begin({ operationId: 'bound-other', base: fixture.published });
    const canonical = git(fixture.repositoryDir, 'rev-parse', operationRef(operationId));
    const other = git(fixture.repositoryDir, 'rev-parse', operationRef('bound-other'));
    const locator = workspaceLocator(target.id);
    git(fixture.repositoryDir, 'update-ref', locator, other, canonical);

    let locatorUpdates = 0;
    const execute: typeof realExec = async (file, args, options) => {
      if (isLocatorUpdate(args, options?.stdin, locator)) locatorUpdates++;
      return REAL_EXEC(file, args, options);
    };
    const store = await fixture.reopen({ exec: execute });
    await expect(store.begin({ operationId, base: fixture.published })).rejects.toMatchObject({
      kind: 'record_corrupt', context: { operationId },
    });
    expect(locatorUpdates).toBe(0);
    expect(git(fixture.repositoryDir, 'rev-parse', operationRef(operationId))).toBe(canonical);
    expect(git(fixture.repositoryDir, 'rev-parse', locator)).toBe(other);
  });

  it('rendezvous at locator CAS preserves the one canonical association under replay contention', async () => {
    const operationId = 'locator-race';
    const workspaceId = workspaceIdFor(operationId);
    const locator = workspaceLocator(workspaceId);
    const barrier = createBarrier();
    let blocked = false;
    let locatorUpdates = 0;
    const execute: typeof realExec = async (file, args, options) => {
      if (isLocatorUpdate(args, options?.stdin, locator)) {
        locatorUpdates++;
        if (!blocked) {
          blocked = true;
          barrier.arrive();
          await barrier.released;
        }
      }
      return REAL_EXEC(file, args, options);
    };
    const firstStore = await fixture.reopen({ exec: execute });
    const secondStore = await fixture.reopen({ exec: execute });

    const first = firstStore.begin({ operationId, base: fixture.published });
    await barrier.waitUntilReached();
    const second = secondStore.begin({ operationId, base: fixture.published });
    try {
      await expect(second).resolves.toMatchObject({ id: workspaceId, base: fixture.published });
    } finally {
      barrier.release();
    }
    await expect(first).resolves.toMatchObject({ id: workspaceId, base: fixture.published });
    barrier.assertReached();

    const canonical = git(fixture.repositoryDir, 'rev-parse', operationRef(operationId));
    expect(locatorUpdates).toBe(2);
    expect(git(fixture.repositoryDir, 'rev-parse', locator)).toBe(canonical);
    await expect(firstStore.inspectOperation(operationId)).resolves.toMatchObject({
      kind: 'workspace', operationId, workspaceId,
    });
  });

  it('keeps public workspace/save/absent queries zero-write', async () => {
    const workspace = await fixture.store.begin({ operationId: 'readonly-begin', base: fixture.published });
    const version = await fixture.store.save({
      workspaceId: workspace.id, operationId: 'readonly-save', message: 'readonly',
    });
    const trace = traceGit();
    const reader = await fixture.reopen({ exec: trace.execute });
    trace.calls.length = 0;
    const before = treeFact(fixture.root);

    await expect(reader.inspectOperation('readonly-begin')).resolves.toMatchObject({
      kind: 'workspace', workspaceId: workspace.id,
    });
    await expect(reader.inspectOperation('readonly-save')).resolves.toMatchObject({
      kind: 'save', status: 'completed', version,
    });
    await expect(reader.inspectOperation('readonly-absent')).resolves.toEqual({
      kind: 'unknown', operationId: 'readonly-absent',
    });

    expect(treeFact(fixture.root)).toBe(before);
    expect(trace.hits(args => args.some(arg =>
      ['update-ref', 'hash-object', 'mktree', 'commit-tree'].includes(arg)))).toBe(0);
    expect(trace.hits(args => args.includes('worktree') && args.includes('add'))).toBe(0);
  });
});
