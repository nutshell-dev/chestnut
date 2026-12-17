import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SNAPSHOT_IGNORE_PATTERNS } from '../../src/assembly/config/snapshot-patterns.js';
import { Snapshot } from '../../src/foundation/snapshot/index.js';
import { NodeFileSystem } from '../../src/foundation/fs/node-fs.js';
import { makeMockAudit } from '../helpers/audit.js';
import { cleanupTempDir, createTrackedTempDir } from '../utils/temp.js';

let gitAvailable = false;
try {
  execFileSync('git', ['--version'], { stdio: 'ignore' });
  gitAvailable = true;
} catch { /* git not found */ }

describe('Phase 2340 Step F: dispatch skill pool snapshot ignores', () => {
  it('only owns pool temporary directory patterns', () => {
    expect(SNAPSHOT_IGNORE_PATTERNS).toEqual(expect.arrayContaining([
      'clawspace/dispatch-skills/*/tmp/',
      'clawspace/dispatch-skills/.tmp-*/',
    ]));
    expect(SNAPSHOT_IGNORE_PATTERNS).not.toContain('clawspace/dispatch-skills/*/repository/');
    expect(SNAPSHOT_IGNORE_PATTERNS).not.toContain('clawspace/dispatch-skills/*/workspaces/');
  });

  describe.skipIf(!gitAvailable)('real Snapshot ignore behavior', () => {
    let root: string | undefined;

    afterEach(async () => {
      if (root !== undefined) await cleanupTempDir(root);
      root = undefined;
    });

    it('excludes VersionStore data and pool temporary directories from Git', async () => {
      root = await createTrackedTempDir('skill-pool-snapshot-ignore-');
      const snapshot = new Snapshot(
        root,
        new NodeFileSystem({ baseDir: root }),
        makeMockAudit(),
        SNAPSHOT_IGNORE_PATTERNS,
      );
      expect((await snapshot.init()).ok).toBe(true);

      const ignoredFiles = [
        'version-store/alpha/repository/.git/HEAD',
        'version-store/alpha/repository/payload.txt',
        'version-store/alpha/workspaces/x/content/SKILL.md',
        'clawspace/dispatch-skills/alpha/tmp/edit/output.txt',
        'clawspace/dispatch-skills/.tmp-summary/manifest.json',
      ];
      for (const relative of ignoredFiles) {
        const absolute = path.join(root, relative);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, `${relative}\n`);
      }

      const status = execFileSync(
        'git',
        ['status', '--porcelain=v1', '--ignored', '--untracked-files=all'],
        { cwd: root, encoding: 'utf8' },
      );
      const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' });
      for (const relative of ignoredFiles) {
        const ignoreMatch = execFileSync(
          'git',
          ['check-ignore', '-v', '--no-index', '--', relative],
          { cwd: root, encoding: 'utf8' },
        );
        expect(ignoreMatch).toContain(relative);
        expect(tracked.split('\n')).not.toContain(relative);
        // Git status never expands a nested .git directory; check-ignore above
        // verifies HEAD while status verifies the visible ignored files.
        if (!relative.includes('/.git/')) expect(status).toContain(`!! ${relative}`);
      }
    });
  });
});
