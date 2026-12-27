import { describe, expect, it } from 'vitest';
import { VersionEngineError } from '../../../../src/foundation/version-engine/index.js';
import { VersionStoreError, type PublishInput } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { injectAuditFault, injectEngineFault, traceVersionEngine } from './helpers/fault-injection.js';
import { beginEdit, expectBytes, writeFiles } from './helpers/workspace-fixture.js';

async function withRepository(run: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const fixture = await createRepositoryFixture({ prefix: 'version-suite-commit-fact-' });
  try {
    await run(fixture);
  } finally {
    await fixture.cleanup();
  }
}

describe('COMMIT-FACT', () => {
  // @verifies VersionStore-OPERATION-RECOVERY
  it('reports not_applied when append explicitly fails before creating a version', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'pre-commit', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'pre-commit\n' });
      });
      const input: PublishInput = {
        operationId: 'pre-commit-publish', candidate, expected: base, metadata: 'pre-commit metadata',
      };
      const cause = new VersionEngineError('engine_failure', 'append not applied', {
        stage: 'append_version', outcome: 'not_applied',
      });
      const injected = injectEngineFault(fixture.engineProvider, 'appendVersion', () => true, cause);
      const store = await fixture.reopen({ engineProvider: injected.engineProvider });
      const error = await store.publish(input).catch((caught: unknown) => caught);
      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { stage: 'append_version', operationId: input.operationId, commit: { kind: 'not_applied' } },
      });
      expect(await fixture.store.readPublished()).toBe(base);
      expect(await fixture.store.inspectOperation(input.operationId)).toEqual({
        kind: 'publish', operationId: input.operationId, status: 'prepared', metadata: input.metadata,
      });
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('keeps the original applied save version when its audit receipt fails', async () => {
    await withRepository(async fixture => {
      const sink = fixture.createAudit('save-receipt-audit.tsv');
      const cause = new Error('injected save audit failure');
      const audit = injectAuditFault(sink.audit, 'snapshot_version_saved', cause);
      const store = await fixture.reopen({ audit: audit.audit });
      const workspace = await store.begin({ operationId: 'save-receipt-begin', base: fixture.published });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'first captured bytes\n' });
      const input = { workspaceId: workspace.id, operationId: 'save-receipt-save', message: 'save receipt' };
      const error = await store.save(input).catch((caught: unknown) => caught);
      expect(audit.faultHit()).toBe(true);
      const fact = await store.inspectOperation(input.operationId);
      expect(fact.kind).toBe('save');
      if (fact.kind !== 'save' || fact.status !== 'completed' || fact.version === null) {
        throw new Error('completed save required');
      }
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { stage: 'audit', operationId: input.operationId, commit: { kind: 'applied', version: fact.version } },
      });
      writeFiles(workspace.path, { 'skills/a/SKILL.md': 'must not be recaptured\n' });
      await expect((await fixture.reopen()).save(input)).resolves.toBe(fact.version);
      expectBytes(await fixture.store.readFiles(fact.version, ['skills/a/SKILL.md']), {
        'skills/a/SKILL.md': 'first captured bytes\n',
      });
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('keeps applied(original version) after publish and reconciles once in a new instance', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'publish-receipt', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'published original\n' });
      });
      const input: PublishInput = {
        operationId: 'publish-receipt-publish', candidate, expected: base, metadata: 'publish receipt metadata\n依据',
      };
      const cause = new Error('injected completed receipt failure');
      const injected = injectEngineFault(fixture.engineProvider, 'compareAndSwapSlot', raw => {
        const value = raw as { nextPayload?: Uint8Array };
        return value.nextPayload !== undefined && new TextDecoder().decode(value.nextPayload).includes('"status":"completed"');
      }, cause);
      const store = await fixture.reopen({ engineProvider: injected.engineProvider });
      const error = await store.publish(input).catch((caught: unknown) => caught);
      const applied = await fixture.store.readPublished();
      expect(injected.faultHit()).toBe(true);
      expect(applied).not.toBe(base);
      expect(error).toBeInstanceOf(VersionStoreError);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { stage: 'publish_receipt', operationId: input.operationId, commit: { kind: 'applied', version: applied } },
      });
      const trace = traceVersionEngine(fixture.engineProvider);
      const reopened = await fixture.reopen({ engineProvider: trace.engineProvider });
      trace.calls.length = 0;
      await expect(reopened.publish(input)).resolves.toEqual({ kind: 'published', version: applied });
      expect(trace.hits('appendVersion')).toBe(0);
      expect(await fixture.store.readPublished()).toBe(applied);
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('reports unknown with its original cause when publication cannot be observed', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'unknown-observation', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'unknown observation\n' });
      });
      const input: PublishInput = {
        operationId: 'unknown-observation-publish', candidate, expected: base, metadata: 'unknown observation',
      };
      const cause = new Error('injected publication observation failure');
      const injected = injectEngineFault(fixture.engineProvider, 'listVersions', () => true, cause);
      const store = await fixture.reopen({ engineProvider: injected.engineProvider });
      const error = await store.publish(input).catch((caught: unknown) => caught);
      expect(injected.faultHit()).toBe(true);
      expect(error).toMatchObject({
        kind: 'engine_failure', cause,
        context: { operationId: input.operationId, commit: { kind: 'unknown' } },
      });
      expect(await fixture.store.readPublished()).toBe(base);
      expect(await fixture.store.inspectOperation(input.operationId)).toMatchObject({ kind: 'publish', status: 'prepared' });
    });
  });

  // @verifies VersionStore-OPERATION-RECOVERY
  it('returns bounded busy without changing identity and resumes the prepared publish', async () => {
    await withRepository(async fixture => {
      const base = fixture.published;
      const { candidate } = await beginEdit(fixture.store, base, 'prepared-resume', root => {
        writeFiles(root, { 'skills/a/SKILL.md': 'prepared resume\n' });
      });
      const input: PublishInput = {
        operationId: 'prepared-resume-publish', candidate, expected: base, metadata: 'prepared resume',
      };
      let remaining = 3;
      let appendHits = 0;
      const busyProvider = {
        ...fixture.engineProvider,
        openVersionEngine: async (options: Parameters<RepositoryFixture['engineProvider']['openVersionEngine']>[0]) => {
          const engine = await fixture.engineProvider.openVersionEngine(options);
          return new Proxy(engine, {
            get(target, property, receiver) {
              const value = Reflect.get(target, property, receiver) as unknown;
              if (property !== 'appendVersion' || typeof value !== 'function') {
                return typeof value === 'function' ? value.bind(target) : value;
              }
              return async (appendInput: unknown) => {
                appendHits++;
                if (remaining-- > 0) return { kind: 'busy' } as const;
                return Reflect.apply(value, target, [appendInput]) as unknown;
              };
            },
          });
        },
      };
      const busyStore = await fixture.reopen({ engineProvider: busyProvider });
      await expect(busyStore.publish(input)).resolves.toEqual({ kind: 'busy', operationId: input.operationId });
      expect(appendHits).toBe(3);
      expect(await fixture.store.readPublished()).toBe(base);
      expect(await fixture.store.inspectOperation(input.operationId)).toMatchObject({ kind: 'publish', status: 'prepared' });
      const result = await (await fixture.reopen()).publish(input);
      expect(result.kind).toBe('published');
      if (result.kind === 'published') {
        expectBytes(await fixture.store.readFiles(result.version, ['skills/a/SKILL.md']), {
          'skills/a/SKILL.md': 'prepared resume\n',
        });
      }
    });
  });
});
