import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SNAPSHOT_IGNORE_PATTERNS } from '../../src/assembly/config/snapshot-patterns.js';
import { createSnapshotFixture, type SnapshotFixture } from '../foundation/snapshot/helpers/fixture.js';

describe('Phase 2340 Step F: dispatch skill pool snapshot ignores', () => {
  let fixture: SnapshotFixture;

  beforeEach(async () => {
    fixture = await createSnapshotFixture('skill-pool-snapshot-ignore-');
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  it('only owns pool temporary directory patterns', () => {
    expect(SNAPSHOT_IGNORE_PATTERNS).toEqual(expect.arrayContaining([
      'clawspace/dispatch-skills/*/tmp/',
      'clawspace/dispatch-skills/.tmp-*/',
    ]));
    expect(SNAPSHOT_IGNORE_PATTERNS).not.toContain('clawspace/dispatch-skills/*/repository/');
    expect(SNAPSHOT_IGNORE_PATTERNS).not.toContain('clawspace/dispatch-skills/*/workspaces/');
  });

  it('excludes VersionStore data and pool temporary directories from the captured tree', async () => {
    const snapshot = fixture.makeSnapshot({ ignorePatterns: SNAPSHOT_IGNORE_PATTERNS });
    expect((await snapshot.init()).ok).toBe(true);
    const ignoredFiles = [
      'version-store/alpha/repository/.git/HEAD',
      'version-store/alpha/repository/payload.txt',
      'version-store/alpha/workspaces/x/content/SKILL.md',
      'clawspace/dispatch-skills/alpha/tmp/edit/output.txt',
      'clawspace/dispatch-skills/.tmp-summary/manifest.json',
    ];
    for (const relative of [...ignoredFiles, 'business.txt']) {
      const absolute = path.join(fixture.dir, relative);
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, `${relative}\n`);
    }
    expect((await snapshot.commit('capture pool ignores')).ok).toBe(true);
    const engine = await fixture.openReadonly();
    const latest = await engine.readLatest();
    expect(latest).not.toBeNull();
    const entries = (await engine.listEntries({ tree: latest!.tree })).map(entry => entry.path);
    for (const relative of ignoredFiles) expect(entries).not.toContain(relative);
    expect(entries).toContain('business.txt');
    expect(entries.some(entry => entry === 'snapshot' || entry.startsWith('snapshot/'))).toBe(false);
  });
});
