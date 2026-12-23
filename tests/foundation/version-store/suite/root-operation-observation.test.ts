import { createHash } from 'node:crypto';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import * as processExec from '../../../../src/foundation/process-exec/index.js';
import { scanLegacyOperationRecords } from '../../../../src/foundation/version-store/legacy-records.js';
import {
  VersionStoreError,
  type RootPublishInput,
  type VersionId,
} from '../../../../src/foundation/version-store/index.js';
import { readOperationFact } from '../operation-test-helper.js';
import { decodeRefCommands, failOperationRecordExec } from './helpers/fault-injection.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { VERSION_SUITE_RUNNER_TIMEOUT_MS } from './helpers/time-budgets.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';

const REAL_EXEC = processExec.exec;
const FILE = 'skills/a/SKILL.md';

function input(operationId: string, candidate: VersionId, expected: VersionId): RootPublishInput {
  return { operationId, candidate, expected, metadata: `metadata:${operationId}\n原文` };
}

function isPublishedCas(args: readonly string[], stdin?: string): boolean {
  return decodeRefCommands(args, stdin).some(command =>
    command.kind === 'update' && command.ref === 'refs/version/published');
}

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

describe.concurrent('VS-ROOT-OPERATION-OBSERVATION', { timeout: VERSION_SUITE_RUNNER_TIMEOUT_MS }, () => {
  it('persists and exposes the root kind, exact input, attempt and verbatim metadata', async () => {
    await withRepository('version-suite-root-observation-', async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'root-observe', root => {
        writeFiles(root, { [FILE]: 'observed root\n' });
      });
      const request = input('root-observe-publish', candidate, base);

      const result = await fixture.store.publishRoot(request);

      expect(result.kind).toBe('published');
      if (result.kind !== 'published') throw new Error('root publish must succeed');
      const version = result.version;
      expect(version).not.toBe(candidate);
      const head = await readOperationFact(fixture.repositoryDir, request.operationId);
      expect(head.record).toMatchObject({
        schema: 2,
        kind: 'root_publish',
        operationId: request.operationId,
        input: {
          ...request,
          metadataSha256: createHash('sha256').update(request.metadata).digest('hex'),
        },
        data: {
          schema: 1,
          kind: 'root_publish',
          status: 'completed',
          candidate,
          expected: base,
          metadata: request.metadata,
          attempts: [{ commit: version, base }],
          result,
        },
      });
      expect(await fixture.store.inspectOperation(request.operationId)).toEqual({
        kind: 'root_publish', operationId: request.operationId, status: 'completed',
        result, metadata: request.metadata,
      });
      await expect(fixture.store.publishRoot({ ...request, metadata: 'drifted metadata' }))
        .rejects.toMatchObject({ kind: 'invalid_argument' });
      expect(await fixture.store.readPublished()).toBe(version);
      const descriptor = JSON.parse(fsSync.readFileSync(
        path.join(fixture.repositoryDir, '.version-store-repository.json'), 'utf8',
      )) as { storageFormat: number };
      expect(descriptor.storageFormat).toBe(3);
    });
  });

  it('reports an applied version after receipt failure and recovers without another publication CAS', async () => {
    await withRepository('version-suite-root-observation-', async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'root-receipt', root => {
        writeFiles(root, { [FILE]: 'receipt recovery\n' });
      });
      const request = input('root-receipt-publish', candidate, base);
      const armed = { value: true };
      let faultHits = 0;
      const exec = failOperationRecordExec(armed, record => {
        const match = record.kind === 'root_publish' && record.operationId === request.operationId &&
          record.data.status === 'completed';
        if (match) faultHits++;
        return match;
      });
      const interrupted = await fixture.reopen({ exec });

      const error = await interrupted.publishRoot(request).catch((caught: unknown) => caught);

      const stalled = await readOperationFact(fixture.repositoryDir, request.operationId);
      if (stalled.record.kind !== 'root_publish') throw new Error('root_publish record expected');
      const attempt = stalled.record.data.attempts[0];
      const version = attempt.commit as VersionId;
      expect(version).not.toBe(candidate);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure',
        context: {
          stage: 'publish_receipt', operationId: request.operationId,
          commit: { kind: 'applied', version },
        },
      });
      expect(faultHits).toBe(1);
      expect(await fixture.store.readPublished()).toBe(version);
      expect(stalled.record.data).toMatchObject({
        status: 'prepared', attempts: [{ commit: version, base }],
      });
      expect(await fixture.store.inspectOperation(request.operationId)).toEqual({
        kind: 'root_publish', operationId: request.operationId, status: 'completed',
        result: { kind: 'published', version }, metadata: request.metadata,
      });
      expect((await readOperationFact(fixture.repositoryDir, request.operationId)).revision).toBe(stalled.revision);

      armed.value = false;
      let publishedCas = 0;
      const recovering = await fixture.reopen({ exec: async (file, args, options) => {
        const stdin = (options as { stdin?: string } | undefined)?.stdin;
        if (file === 'git' && isPublishedCas(args, stdin)) publishedCas++;
        return REAL_EXEC(file, args, options);
      } });
      await expect(recovering.publishRoot(request)).resolves.toEqual({ kind: 'published', version });
      expect(publishedCas).toBe(0);
      expect(await fixture.store.readPublished()).toBe(version);
      expect((await readOperationFact(fixture.repositoryDir, request.operationId)).record).toMatchObject({
        kind: 'root_publish', data: { status: 'completed', result: { kind: 'published', version } },
      });
    });
  });

  it('makes the legacy publication reader explicitly reject rather than reinterpret root_publish', async () => {
    await withRepository('version-suite-root-observation-', async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'root-legacy-reader', root => {
        writeFiles(root, { [FILE]: 'new record kind\n' });
      });
      const request = input('root-legacy-reader-publish', candidate, base);
      await fixture.store.publishRoot(request);
      const head = await readOperationFact(fixture.repositoryDir, request.operationId);
      if (head.record.kind !== 'root_publish') throw new Error('root_publish fixture was not persisted');

      const legacyHash = createHash('sha256').update(`publish:${request.operationId}`).digest('hex');
      const legacyPath = path.join('.git', 'version-store', 'publishes', `${legacyHash}.json`);
      fsSync.mkdirSync(path.dirname(path.join(fixture.repositoryDir, legacyPath)), { recursive: true });
      fsSync.writeFileSync(path.join(fixture.repositoryDir, legacyPath), JSON.stringify(head.record.data));

      const facts = await scanLegacyOperationRecords({
        repositoryDir: fixture.repositoryDir,
        realGitDir: fsSync.realpathSync(path.join(fixture.repositoryDir, '.git')),
        fs: new NodeFileSystem({ baseDir: fixture.repositoryDir }),
        execute: REAL_EXEC,
        diagnostics: { kind: 'readonly' },
      });

      expect(facts.records.some(record => record.operationId === request.operationId)).toBe(false);
      expect(facts.evidence).toContain(`invalid-publish-record:${legacyPath.split(path.sep).join('/')}`);
    });
  });
});
