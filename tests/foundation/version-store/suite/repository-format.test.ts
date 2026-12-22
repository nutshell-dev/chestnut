import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { FileSystem } from '../../../../src/foundation/fs/index.js';
import { exec as realExec } from '../../../../src/foundation/process-exec/index.js';
import {
  openVersionStoreArchive,
  type VersionStore,
} from '../../../../src/foundation/version-store/index.js';
import { seedLegacyHistoryRepository } from '../legacy-history-fixture.js';
import {
  convertOperationsToLegacyFixture,
  readOperationFact,
  replaceOperationFact,
} from '../operation-test-helper.js';
import { decodeRefCommands, failOperationRecordExec } from './helpers/fault-injection.js';
import { deleteRefsBatch, GIT_ENV, git, gitNoFsync } from './helpers/git-trace.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import {
  cloneEmptyTemplateRepository,
  createRepositoryLayout,
  openRepository,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';
import { makeAudit } from '../../../helpers/audit.js';

const REAL_EXEC = realExec;
const DESCRIPTOR = '.version-store-repository.json';
type Exec = typeof realExec;
type OperationHead = Awaited<ReturnType<typeof readOperationFact>>;
type OperationRecord = OperationHead['record'];

interface OpenOptions {
  exec?: Exec;
  fs?: FileSystem;
}

async function open(layout: RepositoryLayout, options: OpenOptions = {}): Promise<VersionStore> {
  const { store } = await openRepository(layout, {
    exec: options.exec,
    fs: options.fs,
    openMode: 'create-if-absent',
  });
  return store;
}

function descriptor(repositoryDir: string): Record<string, unknown> {
  return JSON.parse(fsSync.readFileSync(path.join(repositoryDir, DESCRIPTOR), 'utf8')) as Record<string, unknown>;
}

function operationRef(operationId: string): string {
  return `refs/version/operations/${createHash('sha256').update(operationId).digest('hex')}`;
}

function workspaceId(operationId: string): string {
  return `ws-${createHash('sha256').update(`begin:${operationId}`).digest('hex').slice(0, 24)}`;
}

function cloneReadyBegin(template: OperationRecord, operationId: string, parent: string): OperationRecord {
  if (template.kind !== 'begin' || template.state !== 'ready') throw new Error('ready begin template required');
  const id = workspaceId(operationId);
  return {
    ...template,
    operationId,
    input: { ...template.input, operationId },
    data: {
      ...template.data,
      operationId,
      workspaceId: id,
      branch: `refs/version/workspaces/${id}`,
      path: path.join(parent, id),
    },
  };
}

function gitInput(repositoryDir: string, input: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd: repositoryDir, env: GIT_ENV, encoding: 'utf8', input,
  }).trim();
}

function operationSnapshot(repositoryDir: string): string {
  return git(repositoryDir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/version/operations/');
}

function deleteRefs(repositoryDir: string, prefix: string): void {
  deleteRefsBatch(repositoryDir, prefix);
}

function writeOperationFixtures(
  repositoryDir: string,
  records: readonly OperationRecord[],
): Map<string, string> {
  const input = records.map(record => {
    const json = JSON.stringify(record);
    return `commit ${operationRef(record.operationId)}\n` +
      'committer Chestnut <chestnut@example.invalid> 0 +0000\ndata 0\n' +
      `M 100644 inline record.json\ndata ${Buffer.byteLength(json)}\n${json}\n`;
  }).join('\n');
  execFileSync('git', ['-c', 'core.fsync=none', 'fast-import', '--quiet'], {
    cwd: repositoryDir,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
    input,
  });
  const refToOid = new Map(git(
    repositoryDir,
    'for-each-ref',
    '--format=%(refname) %(objectname)',
    'refs/version/operations/',
  ).split('\n').filter(Boolean).map(line => {
    const [ref, oid] = line.split(' ');
    if (ref === undefined || oid === undefined) throw new Error('Invalid imported operation ref');
    return [ref, oid] as const;
  }));
  return new Map(records.map(record => {
    const ref = operationRef(record.operationId);
    const oid = refToOid.get(ref);
    if (oid === undefined) throw new Error(`Missing imported operation ref: ${ref}`);
    return [record.operationId, oid] as const;
  }));
}

async function completedFacts(layout: RepositoryLayout) {
  await cloneEmptyTemplateRepository(layout.repositoryDir);
  const { store } = await openRepository(layout, { openMode: 'existing' });
  const base = await store.readPublished();
  const workspace = await store.begin({ operationId: 'legacy-begin', base });
  fsSync.mkdirSync(path.join(workspace.path, 'skills/a'), { recursive: true });
  fsSync.writeFileSync(path.join(workspace.path, 'skills/a/SKILL.md'), 'legacy');
  const version = await store.save({
    workspaceId: workspace.id,
    operationId: 'legacy-save',
    message: 'legacy message',
  });
  const published = await store.publish({
    operationId: 'legacy-publish',
    candidate: version,
    prefix: 'skills/a',
    expectedPathRevision: null,
    metadata: 'legacy metadata',
  });
  expect(published.kind).toBe('published');
  return { store, workspace, base, version, published };
}

function forceFormat2(repositoryDir: string): unknown {
  const file = path.join(repositoryDir, DESCRIPTOR);
  const original = descriptor(repositoryDir);
  fsSync.writeFileSync(file, JSON.stringify({ ...original, storageFormat: 2 }));
  deleteRefs(repositoryDir, 'refs/version/workspace-records/');
  return original.repositoryId;
}

async function withLayout(
  run: (layout: RepositoryLayout) => Promise<void>,
): Promise<void> {
  const layout = await createRepositoryLayout('version-suite-format-');
  try {
    await run(layout);
  } finally {
    await layout.cleanup();
  }
}

describe.concurrent('suite FORMAT: real legacy history, migration interruption and in-flight recovery', () => {
  it('the retained format-1 history fixture crosses the upgrade with immutable history and bytes', async () => {
    await withLayout(async layout => {
      const legacy = seedLegacyHistoryRepository(layout.repositoryDir, undefined);
      const store = await open(layout);

      expect(descriptor(layout.repositoryDir)).toMatchObject({
        repositoryId: 'legacy-history-fixture',
        state: 'ready',
        storageFormat: 3,
      });
      await expect(store.readPublished()).resolves.toBe(legacy.version);
      await expect(store.history('alpha')).resolves.toMatchObject([
        { version: legacy.version, operationId: legacy.operationId },
      ]);
      await expect(store.inspectOperation(legacy.operationId)).resolves.toMatchObject({
        kind: 'publish',
        operationId: legacy.operationId,
        status: 'completed',
        metadata: null,
        result: { kind: 'published', version: legacy.version },
      });
      expect(fsSync.readFileSync(legacy.legacyRecordPath, 'utf8')).toBe(legacy.legacyRecordBytes);

      const destination = path.join(layout.root, 'exported');
      await store.exportVersion(legacy.version, 'alpha', destination);
      expect(fsSync.readFileSync(path.join(destination, 'SKILL.md'), 'utf8')).toBe(legacy.bytes);
    });
  });

  it('old save/publish records retain evidence and replay their original completed result', async () => {
    await withLayout(async layout => {
      const facts = await completedFacts(layout);
      convertOperationsToLegacyFixture(layout.repositoryDir, {
        saveWithoutStatus: true,
        publishWithoutMetadata: true,
      });

      const reopened = await open(layout);

      expect(descriptor(layout.repositoryDir)).toMatchObject({ state: 'ready', storageFormat: 3 });
      await expect(reopened.inspectOperation('legacy-save')).resolves.toEqual({
        kind: 'save',
        operationId: 'legacy-save',
        status: 'completed',
        workspaceId: facts.workspace.id,
        version: facts.version,
      });
      await expect(reopened.inspectOperation('legacy-publish')).resolves.toMatchObject({
        kind: 'publish',
        status: 'completed',
        metadata: null,
        result: facts.published,
      });
      await expect(reopened.save({
        workspaceId: facts.workspace.id,
        operationId: 'legacy-save',
        message: 'legacy message',
      })).resolves.toBe(facts.version);
      expect(fsSync.existsSync(path.join(
        layout.repositoryDir, '.git', 'version-store', 'saves', facts.workspace.id,
      ))).toBe(true);
      expect(fsSync.existsSync(path.join(
        layout.repositoryDir, '.git', 'version-store', 'publishes',
      ))).toBe(true);
    });
  });

  it('prepared legacy save/publish phases are imported without inventing completion', async () => {
    await withLayout(async layout => {
      await completedFacts(layout);
      const save = await readOperationFact(layout.repositoryDir, 'legacy-save');
      if (save.record.kind !== 'save') throw new Error('save fixture required');
      await replaceOperationFact(layout.repositoryDir, save, {
        ...save.record,
        data: {
          ...save.record.data,
          status: 'prepared',
          candidate: undefined,
          version: undefined,
          noChange: undefined,
        },
      });
      const publish = await readOperationFact(layout.repositoryDir, 'legacy-publish');
      if (publish.record.kind !== 'publish') throw new Error('publish fixture required');
      await replaceOperationFact(layout.repositoryDir, publish, {
        ...publish.record,
        data: { ...publish.record.data, status: 'prepared', attempts: [], result: undefined },
      });
      convertOperationsToLegacyFixture(layout.repositoryDir);

      const reopened = await open(layout);

      expect(descriptor(layout.repositoryDir)).toMatchObject({ state: 'ready', storageFormat: 3 });
      await expect(reopened.inspectOperation('legacy-save')).resolves.toMatchObject({
        kind: 'save',
        status: 'prepared',
        version: null,
      });
      await expect(reopened.inspectOperation('legacy-publish')).resolves.toMatchObject({
        kind: 'publish',
        status: 'prepared',
      });
    });
  });

  it('65 records recover a later deep-partition failure without rewriting earlier locators', async () => {
    await withLayout(async layout => {
      const store = await open(layout);
      const base = await store.readPublished();
      await store.begin({ operationId: 'mixed-template', base });
      const beginTemplate = (await readOperationFact(layout.repositoryDir, 'mixed-template')).record;
      if (beginTemplate.kind !== 'begin') throw new Error('begin template required');
      const messageSha256 = createHash('sha256').update('fixture').digest('hex');
      const saveTemplate: OperationRecord = {
        schema: 2,
        kind: 'save',
        operationId: 'save-template',
        input: {
          kind: 'save',
          operationId: 'save-template',
          workspaceId: workspaceId('mixed-template'),
          message: 'fixture',
          messageSha256,
        },
        data: {
          schema: 1,
          kind: 'save',
          operationId: 'save-template',
          workspaceId: workspaceId('mixed-template'),
          messageSha256,
          status: 'completed',
          version: base,
          noChange: true,
        },
      };
      const metadataSha256 = createHash('sha256').update('').digest('hex');
      const publishTemplate: OperationRecord = {
        schema: 2,
        kind: 'publish',
        operationId: 'publish-template',
        input: {
          kind: 'publish',
          operationId: 'publish-template',
          candidate: base,
          prefix: 'skills/a',
          expectedPathRevision: null,
          metadata: null,
          metadataSha256,
        },
        data: {
          schema: 1,
          kind: 'publish',
          operationId: 'publish-template',
          candidate: base,
          prefix: 'skills/a',
          expectedPathRevision: null,
          metadataSha256,
          metadata: null,
          status: 'completed',
          attempts: [],
          result: { kind: 'conflict', current: base, retainedCandidate: base },
        },
      };
      deleteRefs(layout.repositoryDir, 'refs/version/operations/');
      deleteRefs(layout.repositoryDir, 'refs/version/workspace-records/');
      let sequence = 0;
      const nextId = (tag: string, prefix = 'ab'): string => {
        for (;;) {
          const id = `D05-${tag}-${sequence++}`;
          if (operationRef(id).startsWith(`refs/version/operations/${prefix}`)) return id;
        }
      };
      const begins = Array.from({ length: 2 }, (_, index) =>
        cloneReadyBegin(beginTemplate, nextId(`begin-${index}`, index === 0 ? 'ab0' : 'abf'), layout.workspaceParent));
      const saves = Array.from({ length: 62 }, (_, index): OperationRecord => {
        if (saveTemplate.kind !== 'save') throw new Error('save template required');
        const operationId = nextId(`save-${index}`);
        return {
          ...saveTemplate,
          operationId,
          input: { ...saveTemplate.input, operationId },
          data: { ...saveTemplate.data, operationId },
        };
      });
      if (publishTemplate.kind !== 'publish') throw new Error('publish template required');
      const publishId = nextId('publish');
      const publish: OperationRecord = {
        ...publishTemplate,
        operationId: publishId,
        input: { ...publishTemplate.input, operationId: publishId },
        data: { ...publishTemplate.data, operationId: publishId },
      };
      const records = [...begins, ...saves, publish];
      const revisions = writeOperationFixtures(layout.repositoryDir, records);
      expect(records).toHaveLength(65);
      fsSync.writeFileSync(path.join(layout.repositoryDir, DESCRIPTOR), JSON.stringify({
        ...descriptor(layout.repositoryDir),
        state: 'ready',
        storageFormat: 2,
      }));
      const before = operationSnapshot(layout.repositoryDir);
      let failLaterPartition = true;
      let failureHits = 0;
      const reads = new Set<string>();
      const failingExec: Exec = async (file, args, options) => {
        if (args.includes('for-each-ref') && args.at(-1) === 'refs/version/operations/abf*' &&
          failLaterPartition) {
          failureHits++;
          throw new Error('injected later migration partition failure');
        }
        return REAL_EXEC(file, args, options);
      };

      await expect(open(layout, { exec: failingExec })).rejects.toBeDefined();

      expect(failureHits).toBe(1);
      expect(descriptor(layout.repositoryDir)).toMatchObject({ state: 'initializing', storageFormat: 2 });
      expect(operationSnapshot(layout.repositoryDir)).toBe(before);
      const [first, later] = begins;
      if (first?.kind !== 'begin' || first.state !== 'ready' ||
        later?.kind !== 'begin' || later.state !== 'ready') throw new Error('begin fixtures required');
      const firstLocator = `refs/version/workspace-records/${first.data.workspaceId}`;
      const laterLocator = `refs/version/workspace-records/${later.data.workspaceId}`;
      expect(git(layout.repositoryDir, 'rev-parse', firstLocator)).toBe(revisions.get(first.operationId));
      expect(git(layout.repositoryDir, 'for-each-ref', '--format=%(refname)', laterLocator)).toBe('');

      failLaterPartition = false;
      const resumedUpdates: string[] = [];
      const resumeExec: Exec = async (file, args, options) => {
        if (args.includes('ls-tree') && args.includes('-z')) reads.add(args.at(-1) ?? '');
        if (args.includes('cat-file') && args.includes('--batch') && typeof options?.stdin === 'string') {
          for (const line of options.stdin.split('\n')) {
            if (/^[0-9a-f]{40}$/.test(line)) reads.add(line);
          }
        }
        for (const command of decodeRefCommands(args, options?.stdin)) {
          if (command.kind === 'update' && command.ref.startsWith('refs/version/workspace-records/')) {
            resumedUpdates.push(command.ref);
          }
        }
        return REAL_EXEC(file, args, options);
      };
      await open(layout, { exec: resumeExec });

      expect(descriptor(layout.repositoryDir)).toMatchObject({ state: 'ready', storageFormat: 3 });
      expect(operationSnapshot(layout.repositoryDir)).toBe(before);
      expect(resumedUpdates).not.toContain(firstLocator);
      expect(reads).toEqual(new Set(revisions.values()));
      for (const record of begins) {
        if (record.kind !== 'begin' || record.state !== 'ready') throw new Error('begin fixture required');
        const locator = `refs/version/workspace-records/${record.data.workspaceId}`;
        expect(git(layout.repositoryDir, 'rev-parse', locator)).toBe(revisions.get(record.operationId));
      }
    });
  }, VERSION_SUITE_RUNNER_TIMEOUT_MS);

  it('an applied candidate with a missing receipt returns its original version after upgrade', async () => {
    await withLayout(async layout => {
      let hits = 0;
      const armed = { value: true };
      const interruptedExec = failOperationRecordExec(armed, record => {
        const match = record.kind === 'save' && record.data.status === 'completed';
        if (match) hits++;
        return match;
      });
      const first = await open(layout, { exec: interruptedExec });
      const base = await first.readPublished();
      const workspace = await first.begin({ operationId: 'begin', base });
      fsSync.writeFileSync(path.join(workspace.path, 'file.txt'), 'before interruption');
      await expect(first.save({ workspaceId: workspace.id, operationId: 'save', message: 'same' }))
        .rejects.toThrow('injected operation record failure');
      expect(hits).toBe(1);
      const pending = await readOperationFact(layout.repositoryDir, 'save');
      expect(pending.record).toMatchObject({ kind: 'save', data: { status: 'candidate' } });
      const version = git(layout.repositoryDir, 'rev-parse', `refs/version/workspaces/${workspace.id}`);
      if (pending.record.kind !== 'save') throw new Error('save record required');
      expect(pending.record.data.candidate).toBe(version);
      const creation = git(layout.repositoryDir, 'rev-parse', operationRef('begin'));
      const identity = forceFormat2(layout.repositoryDir);
      fsSync.writeFileSync(path.join(workspace.path, 'file.txt'), 'after interruption');
      armed.value = false;
      let captures = 0;
      const resumed = await open(layout, {
        exec: async (file, args, options) => {
          if (args.includes('add') && args.includes('-A')) captures++;
          return REAL_EXEC(file, args, options);
        },
      });

      expect(descriptor(layout.repositoryDir)).toMatchObject({
        repositoryId: identity,
        state: 'ready',
        storageFormat: 3,
      });
      expect((await readOperationFact(layout.repositoryDir, 'save')).revision).toBe(pending.revision);
      expect(git(layout.repositoryDir, 'rev-parse', operationRef('begin'))).toBe(creation);
      await expect(resumed.inspectOperation('save')).resolves.toMatchObject({
        status: 'completed',
        version,
      });
      await expect(resumed.save({ workspaceId: workspace.id, operationId: 'save', message: 'same' }))
        .resolves.toBe(version);
      expect(captures).toBe(0);
      expect(git(layout.repositoryDir, 'show', `${version}:file.txt`)).toBe('before interruption');
      expect(fsSync.readFileSync(path.join(workspace.path, 'file.txt'), 'utf8')).toBe('after interruption');
      await expect(resumed.save({ workspaceId: workspace.id, operationId: 'save', message: 'changed' }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      const again = await open(layout, { exec: REAL_EXEC });
      await expect(again.save({ workspaceId: workspace.id, operationId: 'save', message: 'same' }))
        .resolves.toBe(version);
    });
  });

  it('a conflicting workspace association stops format readiness without overwriting either fact', async () => {
    await withLayout(async layout => {
      const store = await open(layout);
      const base = await store.readPublished();
      const workspace = await store.begin({ operationId: 'locator-conflict', base });
      const original = descriptor(layout.repositoryDir);
      const creation = git(layout.repositoryDir, 'rev-parse', operationRef('locator-conflict'));
      const locator = `refs/version/workspace-records/${workspace.id}`;
      gitNoFsync(layout.repositoryDir, 'update-ref', locator, base);
      fsSync.writeFileSync(path.join(layout.repositoryDir, DESCRIPTOR), JSON.stringify({
        ...original,
        state: 'ready',
        storageFormat: 2,
      }));

      await expect(open(layout)).rejects.toMatchObject({ kind: 'record_corrupt' });

      expect(descriptor(layout.repositoryDir)).toMatchObject({
        repositoryId: original.repositoryId,
        state: 'initializing',
        storageFormat: 2,
      });
      expect(git(layout.repositoryDir, 'rev-parse', locator)).toBe(base);
      expect(git(layout.repositoryDir, 'rev-parse', operationRef('locator-conflict'))).toBe(creation);

      gitNoFsync(layout.repositoryDir, 'update-ref', '-d', locator);
      await open(layout, { exec: REAL_EXEC });
      expect(descriptor(layout.repositoryDir)).toMatchObject({ state: 'ready', storageFormat: 3 });
      expect(git(layout.repositoryDir, 'rev-parse', locator)).toBe(creation);
    });
  });

  it('a cross-kind legacy operation collision stops import instead of choosing either record', async () => {
    await withLayout(async layout => {
      const facts = await completedFacts(layout);
      convertOperationsToLegacyFixture(layout.repositoryDir);
      const saveDir = path.join(
        layout.repositoryDir, '.git', 'version-store', 'saves', facts.workspace.id,
      );
      const oldName = fsSync.readdirSync(saveDir)[0];
      if (oldName === undefined) throw new Error('legacy save fixture required');
      const oldPath = path.join(saveDir, oldName);
      const save = JSON.parse(fsSync.readFileSync(oldPath, 'utf8')) as Record<string, unknown>;
      save.operationId = 'legacy-begin';
      const collisionName = `${createHash('sha256')
        .update(`save:${facts.workspace.id}:legacy-begin`)
        .digest('hex')}.json`;
      fsSync.rmSync(oldPath);
      fsSync.writeFileSync(path.join(saveDir, collisionName), JSON.stringify(save));
      const published = await facts.store.readPublished();

      await expect(open(layout)).rejects.toMatchObject({ kind: 'repository_incompatible' });

      expect(descriptor(layout.repositoryDir)).toMatchObject({
        state: 'ready',
        storageFormat: 1,
      });
      expect(git(
        layout.repositoryDir,
        'for-each-ref',
        '--format=%(refname)',
        'refs/version/operations/',
      )).toBe('');
      expect(fsSync.readFileSync(path.join(saveDir, collisionName), 'utf8')).toBe(JSON.stringify(save));
      expect(git(layout.repositoryDir, 'rev-parse', 'refs/version/published')).toBe(published);
      expect(git(layout.repositoryDir, 'rev-parse', `refs/version/workspaces/${facts.workspace.id}`))
        .toBe(facts.version);
    });
  });

  it('rejects a loose symbolic operation ref without following its target', async () => {
    await withLayout(async layout => {
      const store = await open(layout);
      const operationId = 'format-d-loose-symref';
      const base = await store.readPublished();
      await store.begin({ operationId, base });
      const ref = operationRef(operationId);
      const refPath = path.join(layout.repositoryDir, '.git', ...ref.split('/'));
      fsSync.writeFileSync(refPath, 'ref: refs/version/published\n');

      await expect(store.inspectOperation(operationId)).rejects.toMatchObject({
        kind: 'record_corrupt',
        message: 'operation ref must be a direct ref',
        context: { operationId },
      });
      expect(fsSync.readFileSync(refPath, 'utf8')).toBe('ref: refs/version/published\n');
    });
  });

  it.each(['extra file', '100755 mode'] as const)(
    'rejects an operation commit tree with %s', async corruption => {
      await withLayout(async layout => {
        const store = await open(layout);
        const operationId = `format-d-tree-${corruption === 'extra file' ? 'extra' : 'mode'}`;
        const base = await store.readPublished();
        await store.begin({ operationId, base });
        const original = await readOperationFact(layout.repositoryDir, operationId);
        const blob = git(layout.repositoryDir, 'rev-parse', `${original.revision}:record.json`);
        const listing = corruption === 'extra file'
          ? `100644 blob ${blob}\textra.txt\n100644 blob ${blob}\trecord.json\n`
          : `100755 blob ${blob}\trecord.json\n`;
        const tree = gitInput(layout.repositoryDir, listing, 'mktree');
        const damaged = gitNoFsync(
          layout.repositoryDir, 'commit-tree', tree, '-p', original.revision, '-m', 'test-only invalid operation tree',
        );
        gitNoFsync(layout.repositoryDir, 'update-ref', operationRef(operationId), damaged, original.revision);

        await expect(store.inspectOperation(operationId)).rejects.toMatchObject({
          kind: 'record_corrupt',
          message: 'operation commit tree must contain only record.json',
          context: { operationId },
        });
        expect(git(layout.repositoryDir, 'rev-parse', operationRef(operationId))).toBe(damaged);
      });
    },
  );

  it('preserves Chinese and emoji metadata through batched archive reads', async () => {
    await withLayout(async layout => {
      const store = await open(layout);
      const base = await store.readPublished();
      const workspace = await store.begin({ operationId: 'format-d-utf8-begin', base });
      fsSync.mkdirSync(path.join(workspace.path, 'skills/a'), { recursive: true });
      fsSync.writeFileSync(path.join(workspace.path, 'skills/a/SKILL.md'), 'utf8 archive fixture\n');
      const candidate = await store.save({
        workspaceId: workspace.id, operationId: 'format-d-utf8-save', message: '批量读取 🌰',
      });
      const operationId = 'format-d-utf8-publish';
      const metadata = '归档依据：中文与 emoji 🌰🚀\n第二行 ✓';
      const published = await store.publish({
        operationId, candidate, prefix: 'skills/a', expectedPathRevision: null, metadata,
      });
      expect(published.kind).toBe('published');
      const scratchDir = path.join(layout.root, 'format-d-archive-scratch');
      fsSync.mkdirSync(scratchDir);

      const archive = await openVersionStoreArchive({
        repositoryDir: layout.repositoryDir,
        scratchDir,
        fs: layout.fs,
        audit: makeAudit().audit,
      });

      await expect(archive.inspectOperation(operationId)).resolves.toMatchObject({
        kind: 'publish', operationId, status: 'completed', metadata,
      });
    });
  });
});
