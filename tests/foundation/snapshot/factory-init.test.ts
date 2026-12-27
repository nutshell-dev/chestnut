import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { createSnapshot } from '../../../src/foundation/snapshot/index.js';
import { VersionEngineError } from '../../../src/foundation/version-engine/index.js';
import { createSnapshotFixture, type SnapshotFixture } from './helpers/fixture.js';

describe('createSnapshot factory initialization with memory VersionEngine', () => {
  let fixture: SnapshotFixture;

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snap-factory-init-');
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  // @verifies Snapshot-INIT-AND-OPEN
  // @verifies Snapshot-ENGINE-DIAGNOSTIC
  it('returns an initialized instance and reopens idempotently', async () => {
    const snapshot = await createSnapshot(fixture.dir, fixture.fs, fixture.audit, [], undefined, fixture.world);
    expect(fsSync.existsSync(path.join(fixture.dir, 'snapshot', 'store'))).toBe(true);
    expect((await (await fixture.openReadonly()).readLatest())?.summary).toBe('init');
    await expect(createSnapshot(fixture.dir, fixture.fs, fixture.audit, [], undefined, fixture.world))
      .resolves.toBeDefined();
    expect(typeof snapshot.commit).toBe('function');
    fixture.world.emitTestDiagnostic(fixture.storeDir, { stage: 'test_stage', message: 'diagnostic evidence' });
    expect(await fixture.readEvents()).toContainEqual([
      'snapshot_git_stderr',
      `dir=${fixture.dir}`,
      'stderr=[test_stage] diagnostic evidence',
    ]);
  });

  // @verifies Snapshot-INIT-AND-OPEN
  it('throws an init-marked error and preserves the structured cause', async () => {
    const engineProvider = {
      ...fixture.world,
      openVersionEngine: async () => {
        throw new VersionEngineError('engine_failure', 'injected factory open failure', { stage: 'open' });
      },
    };
    const caught = await createSnapshot(
      fixture.dir,
      fixture.fs,
      fixture.audit,
      [],
      undefined,
      engineProvider,
    ).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe('Snapshot.init failed: uncategorized');
    expect((caught as { cause?: unknown }).cause).toMatchObject({
      kind: 'uncategorized',
      output: expect.stringContaining('injected factory open failure'),
    });
  });
});
