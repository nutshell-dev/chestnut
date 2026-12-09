import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import type { VersionId } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryFixture } from './helpers/repository-fixture.js';
import { writeFiles } from './helpers/workspace-fixture.js';
import { git } from './helpers/git-trace.js';

/** WORKSPACE: public workspace identity and real worktree isolation. */
describe('Phase2333 A2 WORKSPACE', () => {
  let fixture: Awaited<ReturnType<typeof createRepositoryFixture>>;

  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'phase2333-workspace-' });
  });

  afterEach(async () => {
    await fixture.cleanup();
  });

  it('returns only a valid public handle backed by the requested real base', async () => {
    const workspace = await fixture.store.begin({ operationId: 'public-handle', base: fixture.published });

    expect(workspace.id).toMatch(/^ws-[0-9a-f]{24}$/);
    expect(workspace.base).toBe(fixture.published);
    expect(path.isAbsolute(workspace.path)).toBe(true);
    expect(Object.keys(workspace).sort()).toEqual(['base', 'id', 'path']);
    expect(JSON.stringify(workspace)).not.toContain('refs/version/');
    expect(fsSync.realpathSync(workspace.path)).toBe(fsSync.realpathSync(
      await fixture.store.inspectOperation('public-handle').then(fact => {
        expect(fact).toEqual({
          kind: 'workspace', operationId: 'public-handle', workspaceId: workspace.id,
          path: workspace.path, base: fixture.published,
        });
        return workspace.path;
      }),
    ));
    expect(git(workspace.path, 'rev-parse', 'HEAD^{commit}')).toBe(fixture.published);
    expect(git(workspace.path, 'rev-parse', '--show-toplevel')).toBe(fsSync.realpathSync(workspace.path));

    // A filesystem path is not silently accepted as an immutable content version.
    await expect(fixture.store.exportVersion(
      workspace.path as VersionId,
      'skills',
      path.join(fixture.root, 'path-is-not-a-version'),
    )).rejects.toMatchObject({ kind: 'invalid_argument' });
  });

  it('keeps same-base edits and saved candidates isolated between two workspaces', async () => {
    const first = await fixture.store.begin({ operationId: 'isolated-a', base: fixture.published });
    const second = await fixture.store.begin({ operationId: 'isolated-b', base: fixture.published });
    expect(second.id).not.toBe(first.id);
    expect(second.path).not.toBe(first.path);

    writeFiles(first.path, { 'skills/only-a.txt': 'from A\n' });
    writeFiles(second.path, { 'skills/only-b.txt': 'from B\n' });
    expect(fsSync.existsSync(path.join(second.path, 'skills/only-a.txt'))).toBe(false);
    expect(fsSync.existsSync(path.join(first.path, 'skills/only-b.txt'))).toBe(false);

    const candidateA = await fixture.store.save({
      workspaceId: first.id, operationId: 'isolated-save-a', message: 'save A',
    });
    const candidateB = await fixture.store.save({
      workspaceId: second.id, operationId: 'isolated-save-b', message: 'save B',
    });
    expect(candidateB).not.toBe(candidateA);

    const exportA = path.join(fixture.root, 'export-a');
    const exportB = path.join(fixture.root, 'export-b');
    await fixture.store.exportVersion(candidateA, 'skills', exportA);
    await fixture.store.exportVersion(candidateB, 'skills', exportB);
    expect(fsSync.readFileSync(path.join(exportA, 'only-a.txt'), 'utf8')).toBe('from A\n');
    expect(fsSync.existsSync(path.join(exportA, 'only-b.txt'))).toBe(false);
    expect(fsSync.readFileSync(path.join(exportB, 'only-b.txt'), 'utf8')).toBe('from B\n');
    expect(fsSync.existsSync(path.join(exportB, 'only-a.txt'))).toBe(false);
  });
});
