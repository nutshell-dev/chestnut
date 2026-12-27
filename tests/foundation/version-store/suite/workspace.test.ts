import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import type { VersionId } from '../../../../src/foundation/version-store/index.js';
import { createRepositoryFixture, type RepositoryFixture } from './helpers/repository-fixture.js';
import { expectBytes, writeFiles } from './helpers/workspace-fixture.js';

describe('VS-WORKSPACE', () => {
  let fixture: RepositoryFixture;
  beforeEach(async () => {
    fixture = await createRepositoryFixture({ prefix: 'phase2399-workspace-' });
  });
  afterEach(async () => {
    await fixture.cleanup();
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('returns only a valid public handle backed by the requested real base', async () => {
    const workspace = await fixture.store.begin({ operationId: 'public-handle', base: fixture.published });
    expect(workspace.id).toMatch(/^ws-[0-9a-f]{24}$/);
    expect(workspace.base).toBe(fixture.published);
    expect(path.isAbsolute(workspace.path)).toBe(true);
    expect(Object.keys(workspace).sort()).toEqual(['base', 'id', 'path']);
    expect(JSON.stringify(workspace)).not.toContain('refs/version/');
    expect(path.dirname(workspace.path)).toBe(fixture.workspaceParent);
    expect(fsSync.realpathSync(workspace.path)).toBe(fsSync.realpathSync(path.join(fixture.workspaceParent, workspace.id)));
    await expect(fixture.store.inspectOperation('public-handle')).resolves.toEqual({
      kind: 'workspace', operationId: 'public-handle', workspaceId: workspace.id,
      path: workspace.path, base: fixture.published,
    });
    await expect(fixture.store.exportVersion(
      workspace.path as VersionId,
      'skills',
      path.join(fixture.root, 'path-is-not-a-version'),
    )).rejects.toMatchObject({ kind: 'unknown_version' });
  });

  // @verifies VersionStore-WORKSPACE-AND-CANDIDATE
  it('keeps same-base edits and saved candidates isolated between two workspaces', async () => {
    const first = await fixture.store.begin({ operationId: 'isolated-a', base: fixture.published });
    const second = await fixture.store.begin({ operationId: 'isolated-b', base: fixture.published });
    expect(second.id).not.toBe(first.id);
    expect(second.path).not.toBe(first.path);
    writeFiles(first.path, { 'skills/only-a.txt': 'from A\n' });
    writeFiles(second.path, { 'skills/only-b.txt': 'from B\n' });
    expect(fsSync.existsSync(path.join(second.path, 'skills/only-a.txt'))).toBe(false);
    expect(fsSync.existsSync(path.join(first.path, 'skills/only-b.txt'))).toBe(false);
    const candidateA = await fixture.store.save({ workspaceId: first.id, operationId: 'isolated-save-a', message: 'save A' });
    const candidateB = await fixture.store.save({ workspaceId: second.id, operationId: 'isolated-save-b', message: 'save B' });
    expect(candidateB).not.toBe(candidateA);
    expectBytes(await fixture.store.readFiles(candidateA, ['skills/only-a.txt']), { 'skills/only-a.txt': 'from A\n' });
    expectBytes(await fixture.store.readFiles(candidateB, ['skills/only-b.txt']), { 'skills/only-b.txt': 'from B\n' });
    const exportA = path.join(fixture.root, 'export-a');
    const exportB = path.join(fixture.root, 'export-b');
    await fixture.store.exportVersion(candidateA, 'skills', exportA);
    await fixture.store.exportVersion(candidateB, 'skills', exportB);
    expect(fsSync.existsSync(path.join(exportA, 'only-b.txt'))).toBe(false);
    expect(fsSync.existsSync(path.join(exportB, 'only-a.txt'))).toBe(false);
  });
});
