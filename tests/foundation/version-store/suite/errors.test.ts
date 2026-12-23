import { describe, expect, it } from 'vitest';
import { ProcessExecError } from '../../../../src/foundation/process-exec/index.js';
import {
  VersionStoreError,
  type VersionStoreErrorKind,
} from '../../../../src/foundation/version-store/index.js';
import { makeAudit } from '../../../helpers/audit.js';
import { injectAuditFault, injectGitFault } from './helpers/fault-injection.js';
import {
  createRepositoryLayout,
  openRepository,
  type RepositoryLayout,
} from './helpers/repository-fixture.js';
import { beginEdit, publishCandidate, writeFiles } from './helpers/workspace-fixture.js';

async function withCleanup(
  run: (layout: (prefix: string) => Promise<RepositoryLayout>) => Promise<void>,
): Promise<void> {
  const cleanups: Array<() => Promise<void>> = [];
  async function layout(prefix: string): Promise<RepositoryLayout> {
    const value = await createRepositoryLayout(prefix);
    cleanups.push(value.cleanup);
    return value;
  }

  try {
    await run(layout);
  } finally {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  }
}

async function caught(action: () => Promise<unknown>): Promise<unknown> {
  return action().catch((error: unknown) => error);
}

describe.concurrent('VS-ERRORS: stable public failures', () => {
  it('L: every public kind retains the supplied cause and complete structured context', () => {
    const kinds = [
      'invalid_argument', 'repository_incompatible', 'repository_absent', 'repo_init_failed',
      'unknown_workspace', 'unknown_version', 'not_found', 'candidate_out_of_scope',
      'record_corrupt', 'save_conflict', 'symlink_escape', 'unsupported_entry',
      'backend_failure', 'observation_failed', 'persistence_unconfirmed',
    ] as const satisfies readonly VersionStoreErrorKind[];
    expect(kinds).toHaveLength(15);

    for (const kind of kinds) {
      const cause = new Error(`cause:${kind}`);
      const context = {
        stage: `stage:${kind}`,
        operationId: `operation:${kind}`,
        evidence: [`evidence:${kind}`, 'second-line'],
        commit: { kind: 'unknown' },
      } as const;
      const error = new VersionStoreError(kind, `message:${kind}`, { cause, context });
      expect(error).toMatchObject({ name: 'VersionStoreError', kind, cause, context });
    }
  });

  it('G: argument validation is stable and does not classify from backend text', async () => {
    await withCleanup(async layout => {
      const f = await layout('version-suite-errors-arguments-');
      const { store } = await openRepository(f, { openMode: 'create-if-absent' });
      const base = await store.readPublished();
      const emptyOperation = await caught(() => store.begin({ operationId: '', base }));
      expect(emptyOperation).toBeInstanceOf(VersionStoreError);
      expect(emptyOperation).toMatchObject({
        kind: 'invalid_argument',
        context: { stage: 'validate', evidence: [], commit: { kind: 'not_applied' } },
      });

      const { candidate } = await beginEdit(store, base, 'errors-arguments', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
      });
      const inputs = [
        { operationId: 'errors-prefix-absolute', prefix: '/absolute', metadata: 'm' },
        { operationId: 'errors-prefix-escape', prefix: '../escape', metadata: 'm' },
        { operationId: 'errors-prefix-syntax', prefix: 'skills/*', metadata: 'm' },
        { operationId: 'errors-metadata-size', prefix: 'skills/a', metadata: 'x'.repeat(16_001) },
      ];
      for (const input of inputs) {
        const error = await caught(() => store.publish({
          ...input,
          candidate,
          expectedPathRevision: null,
        }));
        expect(error).toBeInstanceOf(VersionStoreError);
        expect(error).toMatchObject({
          kind: 'invalid_argument',
          cause: undefined,
          context: { stage: 'validate', evidence: [], commit: { kind: 'not_applied' } },
        });
      }
    });
  });

  it('D: a real publish boundary retains ProcessExecError, stage, id, evidence and unknown commit', async () => {
    await withCleanup(async layout => {
      const f = await layout('version-suite-errors-unknown-');
      const initial = await openRepository(f, { openMode: 'create-if-absent' });
      const { candidate } = await beginEdit(initial.store, await initial.store.readPublished(), 'errors-unknown', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
      });
      const unique = `unique-${'原文'.repeat(2_000)}-end`;
      const cause = new ProcessExecError({
        message: 'injected rev-list failure',
        exitCode: 128,
        stderr: `stderr: repository absent is only text ${unique}`,
        output: `output:${unique}`,
      }) as ProcessExecError & { stdout?: string };
      cause.stdout = `stdout:${unique}`;
      const injected = injectGitFault(args => args.includes('rev-list'), { cause });
      const reopened = await openRepository(f, { exec: injected.execute });

      const error = await caught(() => publishCandidate(
        reopened.store,
        'errors-unknown',
        candidate,
        'skills/a',
        null,
      ));
      expect(injected.faultHit()).toBe(true);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure',
        cause,
        context: {
          stage: 'observe',
          operationId: 'errors-unknown-publish',
          commit: { kind: 'unknown' },
        },
      });
      const typed = error as VersionStoreError;
      const evidence = typed.context.evidence.join('\n');
      expect(evidence).toContain(`stdout=stdout:${unique}`);
      expect(evidence).toContain(`stderr=stderr: repository absent is only text ${unique}`);
      expect(evidence).toContain(`output=output:${unique}`);
      expect(typed.kind).not.toBe('repository_absent');
      expect(typed.message.length).toBeLessThan(500);
    });
  });

  it('D: a post-commit audit failure reports applied(version), not a false rollback', async () => {
    await withCleanup(async layout => {
      const f = await layout('version-suite-errors-applied-');
      const { audit } = makeAudit();
      const auditError = new Error('saved event medium unavailable');
      const injected = injectAuditFault(audit, 'snapshot_version_saved', auditError);
      const { store } = await openRepository(f, {
        openMode: 'create-if-absent',
        audit: injected.audit,
      });
      const base = await store.readPublished();
      const workspace = await store.begin({ operationId: 'errors-applied-begin', base });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'committed\n' });

      const error = await caught(() => store.save({
        workspaceId: workspace.id,
        operationId: 'errors-applied-save',
        message: 'committed before audit',
      }));
      expect(injected.faultHit()).toBe(true);
      const fact = await store.inspectOperation('errors-applied-save');
      expect(fact).toMatchObject({ kind: 'save', status: 'completed' });
      if (fact.kind !== 'save' || fact.status !== 'completed' || fact.version === null) {
        throw new Error('completed save fact required');
      }
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'backend_failure',
        cause: auditError,
        context: {
          stage: 'audit',
          operationId: 'errors-applied-save',
          commit: { kind: 'applied', version: fact.version },
        },
      });
    });
  });
});
