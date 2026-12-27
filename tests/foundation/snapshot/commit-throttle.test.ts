import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { COMMIT_THROTTLE_MS } from '../../../src/foundation/snapshot/snapshot.js';
import { createSnapshotFixture, wrapEngine, type SnapshotFixture } from './helpers/fixture.js';

describe('Snapshot commit throttle with memory VersionEngine', () => {
  let fixture: SnapshotFixture;

  beforeEach(async () => {
    fixture = await createSnapshotFixture('snapshot-throttle-');
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await fixture.cleanup();
  });

  function trackedEngine() {
    let captures = 0;
    let appends = 0;
    const engineProvider = wrapEngine(fixture.world, engine => ({
      ...engine,
      captureDirectory: async input => {
        captures++;
        return engine.captureDirectory(input);
      },
      appendVersion: async input => {
        appends++;
        return engine.appendVersion(input);
      },
    }));
    return { engineProvider, counts: () => ({ captures, appends }) };
  }

  it('skips a changed commit inside the 30s window without capturing', async () => {
    const tracked = trackedEngine();
    const snapshot = fixture.makeSnapshot({ engineProvider: tracked.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'file.ts'), 'one');
    expect((await snapshot.commit('turn-1')).ok).toBe(true);
    const before = tracked.counts();
    await fsp.writeFile(path.join(fixture.dir, 'file.ts'), 'two');
    expect((await snapshot.commit('turn-2')).ok).toBe(true);
    expect(tracked.counts()).toEqual(before);
  });

  it('captures and appends again after the throttle window', async () => {
    const tracked = trackedEngine();
    const snapshot = fixture.makeSnapshot({ engineProvider: tracked.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'file.ts'), 'one');
    await snapshot.commit('turn-a');
    const before = tracked.counts();
    await fsp.writeFile(path.join(fixture.dir, 'file.ts'), 'two');
    vi.advanceTimersByTime(COMMIT_THROTTLE_MS + 1);
    expect((await snapshot.commit('turn-b')).ok).toBe(true);
    expect(tracked.counts()).toEqual({ captures: before.captures + 1, appends: before.appends + 1 });
  });

  // @verifies Snapshot-HISTORY-AND-NOCHANGE
  // @verifies Snapshot-STATE-RECOVERY
  it('clears persisted degraded state after a successful no-change observation', async () => {
    const snapshot = fixture.makeSnapshot();
    await snapshot.init();
    const statePath = path.join(fixture.dir, 'snapshot', 'state.json');
    await fsp.writeFile(statePath, JSON.stringify({ kind: 'degraded', failures: 1, degradedAt: Date.now() }));
    await snapshot.init();
    expect((await snapshot.commit('no-change')).ok).toBe(true);
    expect(fsSync.existsSync(statePath)).toBe(false);
  });

  // @verifies Snapshot-FAILURE-AND-DEGRADATION
  it('keeps degraded state and avoids engine operations when throttled', async () => {
    const tracked = trackedEngine();
    const snapshot = fixture.makeSnapshot({ engineProvider: tracked.engineProvider });
    await snapshot.init();
    await fsp.writeFile(path.join(fixture.dir, 'file.ts'), 'one');
    await snapshot.commit('successful');
    const statePath = path.join(fixture.dir, 'snapshot', 'state.json');
    await fsp.writeFile(statePath, JSON.stringify({ kind: 'degraded', failures: 1, degradedAt: Date.now() }));
    await snapshot.init();
    const before = tracked.counts();
    await fsp.writeFile(path.join(fixture.dir, 'file.ts'), 'two');
    expect((await snapshot.commit('throttled')).ok).toBe(true);
    expect(tracked.counts()).toEqual(before);
    expect(JSON.parse(await fsp.readFile(statePath, 'utf8'))).toMatchObject({ kind: 'degraded', failures: 1 });
  });
});
