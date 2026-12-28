import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createVersionStore,
  VersionStoreError,
  type PublishInput,
  type VersionStoreErrorKind,
} from '../../../../src/foundation/version-store/index.js';
import { injectAuditFault, injectEngineFault } from './helpers/fault-injection.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { beginEdit, writeFiles } from './helpers/workspace-fixture.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-errors-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('VS-ERRORS: stable public failures', () => {
  // @verifies VersionStore-FAILURE-PROTOCOL
  it('L: every public kind retains the supplied cause and complete structured context', () => {
    const kinds = [
      'invalid_input', 'repository_absent', 'repository_incompatible', 'init_failed',
      'unknown_version', 'unknown_workspace', 'save_conflict', 'record_corrupt',
      'unsupported_content', 'engine_failure', 'durability_unconfirmed',
    ] as const satisfies readonly VersionStoreErrorKind[];
    expect(kinds).toHaveLength(11);
    for (const kind of kinds) {
      const cause = new Error(`cause:${kind}`);
      const context = {
        stage: `stage:${kind}`, operationId: `operation:${kind}`,
        evidence: [`evidence:${kind}`, 'second-line'], commit: { kind: 'unknown' },
      } as const;
      const error = new VersionStoreError(kind, `message:${kind}`, { cause, context });
      expect(error).toMatchObject({ name: 'VersionStoreError', kind, cause, context, outcome: 'unknown' });
    }
    const applied = new VersionStoreError('engine_failure', 'applied', {
      context: { stage: 'publish_receipt', evidence: [], commit: { kind: 'applied', version: 'v' } },
    });
    expect(applied).toMatchObject({ outcome: 'applied', appliedId: 'v' });
  });

  // @verifies VersionStore-FAILURE-PROTOCOL
  it('G: argument validation is stable and does not classify from backend text', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      await expect(fixture.store.begin({ operationId: '', base })).rejects.toMatchObject({
        kind: 'invalid_input',
        context: { stage: 'validate', evidence: [], commit: { kind: 'not_applied' } },
      });
      const { candidate } = await beginEdit(fixture.store, base, 'errors-arguments', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
      });
      const invalid: PublishInput[] = [
        { operationId: 'errors-metadata-size', candidate, expected: base, metadata: 'x'.repeat(16_001) },
        { operationId: 'errors-base-mismatch', candidate, expected: 'not-the-candidate-base', metadata: 'm' },
      ];
      for (const input of invalid) {
        await expect(fixture.store.publish(input)).rejects.toMatchObject({
          kind: 'invalid_input',
          context: { stage: 'validate', evidence: [], commit: { kind: 'not_applied' } },
        });
      }
      await expect(fixture.store.save({
        workspaceId: 'missing', operationId: 'errors-message-size', message: 'x'.repeat(32_001),
      })).rejects.toMatchObject({ kind: 'invalid_input', context: { stage: 'validate' } });
    });
  });

  // @verifies VersionStore-FAILURE-PROTOCOL
  it('D: an L1 publish boundary retains its original cause, id and unknown commit', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'errors-unknown', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'candidate\n' });
      });
      const cause = new Error('injected engine observation failure');
      const injected = injectEngineFault(fixture.engineProvider, 'listVersions', () => true, cause);
      const store = await fixture.reopen({ engineProvider: injected.engineProvider });
      const input: PublishInput = {
        operationId: 'errors-unknown-publish', candidate, expected: base, metadata: 'm',
      };
      const error = await store.publish(input).catch((caught: unknown) => caught);
      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { stage: 'publish', operationId: input.operationId, commit: { kind: 'unknown' } },
      });
      expect(error).not.toMatchObject({ kind: 'repository_absent' });
    });
  });

  // @verifies VersionStore-AUDIT-FAILURE
  it('D: a post-save audit failure reports applied(version), not a false rollback', async () => {
    await withRepository(async fixture => {
      const auditError = new Error('saved event medium unavailable');
      const injected = injectAuditFault(fixture.audit, 'snapshot_version_saved', auditError);
      const store = await fixture.reopen({ audit: injected.audit });
      const workspace = await store.begin({ operationId: 'errors-applied-begin', base: fixture.published });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'committed\n' });
      const error = await store.save({
        workspaceId: workspace.id, operationId: 'errors-applied-save', message: 'committed before audit',
      }).catch((caught: unknown) => caught);
      const fact = await store.inspectOperation('errors-applied-save');
      expect(fact.kind).toBe('save');
      if (fact.kind !== 'save' || fact.status !== 'completed' || fact.version === null) {
        throw new Error('completed save fact required');
      }
      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause: auditError,
        context: {
          stage: 'audit', operationId: 'errors-applied-save', commit: { kind: 'applied', version: fact.version },
        },
      });
    });
  });

  // @verifies VersionStore-FAILURE-PROTOCOL
  it('G: public operations surface typed failures without leaking backend storage details', async () => {
    await withRepository(async fixture => {
      const expectPublicFailure = async (
        operation: () => Promise<unknown>,
        kind: VersionStoreErrorKind,
      ): Promise<void> => {
        const error = await operation().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(VersionStoreError);
        if (!(error instanceof VersionStoreError)) throw new Error('VersionStoreError required');
        expect(error).toMatchObject({ kind, context: { commit: { kind: 'not_applied' } } });
        expect(error.message).not.toMatch(/\bgit\b|refs\/|\.git\b/i);
        expect(error.context.evidence.join('\n')).not.toMatch(/\bgit\b|refs\/|\.git\b/i);
      };

      await expectPublicFailure(() => createVersionStore({
        ownerRoot: fixture.root,
        libraryId: 'absent-lib',
        fsFactory: fixture.fsFactory,
        audit: fixture.audit,
        openMode: 'existing',
      }), 'repository_absent');
      await expectPublicFailure(
        () => fixture.store.readFiles('ver-nonexistent-000', ['skills/a/SKILL.md']),
        'unknown_version',
      );
      await expectPublicFailure(() => fixture.store.save({
        workspaceId: 'ws-nonexistent', operationId: 'err-unknown-ws', message: 'm',
      }), 'unknown_workspace');
      await expectPublicFailure(
        () => fixture.store.exportVersion(
          fixture.published,
          'skills/does-not-exist',
          path.join(fixture.root, 'err-export-out'),
        ),
        'unknown_version',
      );
    });
  });
});
