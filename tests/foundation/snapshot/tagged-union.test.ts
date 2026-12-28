import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import type { FileSystem } from '../../../src/foundation/fs/index.js';
import { VersionEngineError } from '../../../src/foundation/version-engine/index.js';
import { createNoFsyncFileSystem } from '../../utils/no-fsync-fs.js';
import { createSnapshotFixture, wrapEngine, type SnapshotFixture } from './helpers/fixture.js';

describe('SnapshotState tagged union with memory VersionEngine', () => {
  let fixture: SnapshotFixture;
  const statePath = () => path.join(fixture.dir, 'snapshot', 'state.json');

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snap-tagged-union-');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fixture.cleanup();
  });

  function failingEngine() {
    let armed = false;
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      appendVersion: async input => {
        if (armed) throw new VersionEngineError('engine_failure', 'injected state failure', { stage: 'append_version' });
        return engine.appendVersion(input);
      },
    }));
    return { engineProvider, arm: (value: boolean) => { armed = value; } };
  }

  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('persists the tagged-union shape after a commit failure', async () => {
    const failing = failingEngine();
    const snapshot = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm(true);
    await snapshot.commit('fail-1');
    expect(JSON.parse(await fsp.readFile(statePath(), 'utf8'))).toEqual({
      kind: 'degraded', failures: 1, degradedAt: expect.any(Number),
    });
  });

  // @verifies Snapshot-STATE-RECOVERY
  it('clears persisted state after a successful commit', async () => {
    const failing = failingEngine();
    const snapshot = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm(true);
    await snapshot.commit('fail-1');
    expect(fsSync.existsSync(statePath())).toBe(true);
    failing.arm(false);
    expect((await snapshot.commit('success')).ok).toBe(true);
    expect(fsSync.existsSync(statePath())).toBe(false);
  });

  // @verifies Snapshot-STATE-RECOVERY
  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('migrates legacy schema, preserves its count and emits audit', async () => {
    const failing = failingEngine();
    await fixture.makeSnapshot().init();
    await fsp.writeFile(statePath(), JSON.stringify({ consecutiveFailures: 2, degradedAt: 4242 }));
    const snapshot = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm(true);
    await snapshot.commit('fail-3');
    const events = await fixture.readEvents();
    expect(events).toContainEqual([SNAPSHOT_AUDIT_EVENTS.LEGACY_SCHEMA_MIGRATED, 'failures=2', 'degradedAt=4242']);
    expect(events).toContainEqual([SNAPSHOT_AUDIT_EVENTS.DEGRADED, `dir=${fixture.dir}`, 'consecutive=3']);
  });

  // @verifies Snapshot-STATE-RECOVERY
  it('migrates legacy partial state with a bounded fallback timestamp', async () => {
    const failing = failingEngine();
    await fixture.makeSnapshot().init();
    await fsp.writeFile(statePath(), JSON.stringify({ consecutiveFailures: 1 }));
    const before = Date.now();
    const snapshot = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm(true);
    await snapshot.commit('fail-2');
    const after = Date.now();
    const state = JSON.parse(await fsp.readFile(statePath(), 'utf8'));
    expect(state.kind).toBe('degraded');
    expect(state.failures).toBe(2);
    expect(state.degradedAt).toBeGreaterThanOrEqual(before);
    expect(state.degradedAt).toBeLessThanOrEqual(after);
    expect(await fixture.readEvents()).toContainEqual([
      SNAPSHOT_AUDIT_EVENTS.COMMIT_FAILED,
      `dir=${fixture.dir}`,
      'context=state_restored_from_disk',
      'consecutive=1',
    ]);
  });

  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('emits DEGRADED only on the third consecutive failure', async () => {
    const failing = failingEngine();
    const snapshot = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm(true);
    await snapshot.commit('fail-1');
    await snapshot.commit('fail-2');
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED)).toHaveLength(0);
    await snapshot.commit('fail-3');
    await snapshot.commit('fail-4');
    expect((await fixture.readEvents()).filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED)).toHaveLength(1);
  });

  // @verifies Snapshot-STATE-DURABILITY
  // @verifies Snapshot-COMMIT-FAILURE
  it('reports persistFailed when the atomic state write is not durable', async () => {
    const failing = failingEngine();
    const baseFs = createNoFsyncFileSystem(fixture.dir);
    const failingFs = Object.create(baseFs) as FileSystem;
    let durabilityHits = 0;
    failingFs.writeAtomic = async (relativePath, content) => {
      if (relativePath === path.join('snapshot', 'state.json')) {
        durabilityHits++;
        await baseFs.writeAtomic(relativePath, content);
        return {
          kind: 'committed_durability_unknown',
          error: Object.assign(new Error('injected fsync uncertainty'), { code: 'EIO' }),
        };
      }
      return baseFs.writeAtomic(relativePath, content);
    };
    const snapshot = fixture.makeSnapshot({ fs: failingFs, engineProvider: failing.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm(true);
    const result = await snapshot.commit('fail-persistence');
    expect(result).toMatchObject({ ok: false, error: { persistFailed: true } });
    expect(durabilityHits).toBe(1);
    const events = await fixture.readEvents();
    expect(events.some(event => event[0] === SNAPSHOT_AUDIT_EVENTS.PERSIST_FAILED
      && event.some(col => col.includes('committed_durability_unknown')))).toBe(true);
    expect(events).toContainEqual([
      SNAPSHOT_AUDIT_EVENTS.COMMIT_FAILED,
      `dir=${fixture.dir}`,
      'context=persist_failed',
      'kind=uncategorized',
      'consecutive=1',
    ]);
  });
});
