import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { SNAPSHOT_AUDIT_EVENTS } from '../../../src/foundation/snapshot/audit-events.js';
import { VersionEngineError } from '../../../src/foundation/version-engine/index.js';
import { createSnapshotFixture, wrapEngine, type SnapshotFixture } from './helpers/fixture.js';

describe('Snapshot consecutive failure persistence with memory VersionEngine', () => {
  let fixture: SnapshotFixture;

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snap-singleton-');
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  function failingEngine() {
    let armed = false;
    let hits = 0;
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      appendVersion: async input => {
        if (armed) {
          hits++;
          throw new VersionEngineError('engine_failure', 'injected consecutive failure', { stage: 'append_version' });
        }
        return engine.appendVersion(input);
      },
    }));
    return { engineProvider, arm: () => { armed = true; }, hits: () => hits };
  }

  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('persists degraded tagged state after three failures', async () => {
    const failing = failingEngine();
    const snapshot = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm();
    await snapshot.commit('fail-1');
    await snapshot.commit('fail-2');
    await snapshot.commit('fail-3');
    const persistPath = path.join(fixture.dir, 'snapshot', 'state.json');
    expect(fsSync.existsSync(persistPath)).toBe(true);
    expect(JSON.parse(await fsp.readFile(persistPath, 'utf8'))).toEqual({
      kind: 'degraded',
      failures: 3,
      degradedAt: expect.any(Number),
    });
    expect(failing.hits()).toBe(3);
  });

  // @verifies Snapshot-STATE-RECOVERY
  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('restores two prior failures in a new instance and degrades on the next failure', async () => {
    const failing = failingEngine();
    const first = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await first.init();
    await fsp.writeFile(path.join(fixture.dir, 'data.txt'), 'hello');
    failing.arm();
    await first.commit('fail-1');
    await first.commit('fail-2');
    const reopened = fixture.makeSnapshot({ engineProvider: failing.engineProvider });
    await reopened.init();
    await reopened.commit('fail-3');
    const events = await fixture.readEvents();
    expect(events).toContainEqual([
      SNAPSHOT_AUDIT_EVENTS.COMMIT_FAILED,
      `dir=${fixture.dir}`,
      'context=state_restored_from_disk',
      'consecutive=2',
    ]);
    expect(events.filter(event => event[0] === SNAPSHOT_AUDIT_EVENTS.DEGRADED))
      .toEqual([[SNAPSHOT_AUDIT_EVENTS.DEGRADED, `dir=${fixture.dir}`, 'consecutive=3']]);
    expect(failing.hits()).toBe(3);
  });
});
