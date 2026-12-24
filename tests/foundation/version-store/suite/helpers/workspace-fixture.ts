import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { expect } from 'vitest';
import type {
  EditWorkspace,
  PublishResult,
  VersionId,
  VersionStore,
} from '../../../../../src/foundation/version-store/index.js';

export function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [relative, content] of Object.entries(files)) {
    const destination = path.join(root, relative);
    fsSync.mkdirSync(path.dirname(destination), { recursive: true });
    fsSync.writeFileSync(destination, content);
  }
}

export async function beginEdit(
  store: VersionStore,
  base: VersionId,
  tag: string,
  write: (workspacePath: string) => void = () => {},
): Promise<{ workspace: EditWorkspace; candidate: VersionId }> {
  const workspace = await store.begin({ operationId: `${tag}-begin`, base });
  write(workspace.path);
  const candidate = await store.save({
    workspaceId: workspace.id,
    operationId: `${tag}-save`,
    message: `edit ${tag}`,
  });
  return { workspace, candidate };
}

export async function publishCandidate(
  store: VersionStore,
  tag: string,
  candidate: VersionId,
  expected: VersionId,
  metadata = `metadata:${tag}`,
): Promise<PublishResult> {
  return store.publish({ operationId: `${tag}-publish`, candidate, expected, metadata });
}

export async function publishFiles(
  store: VersionStore,
  tag: string,
  files: Record<string, string | Buffer>,
  expected?: VersionId,
): Promise<{ version: VersionId; candidate: VersionId; workspace: EditWorkspace }> {
  const base = expected ?? await store.readPublished();
  const { workspace, candidate } = await beginEdit(
    store,
    base,
    tag,
    root => writeFiles(root, files),
  );
  const result = await publishCandidate(store, tag, candidate, base);
  expect(result.kind).toBe('published');
  if (result.kind !== 'published') throw new Error(`expected published result, got ${result.kind}`);
  return { version: result.version, candidate, workspace };
}

/** Two immutable whole-root versions for fixed-version read scenarios. */
export async function createVersionLineage(
  store: VersionStore,
  tag = 'lineage',
  prefix = 'skills/a',
): Promise<{
  v1: VersionId;
  v2: VersionId;
  candidate1: VersionId;
  candidate2: VersionId;
}> {
  const file = `${prefix}/SKILL.md`;
  const first = await publishFiles(store, `${tag}-v1`, { [file]: 'v1\n' });
  const second = await publishFiles(store, `${tag}-v2`, { [file]: 'v2\n' }, first.version);
  return {
    v1: first.version,
    v2: second.version,
    candidate1: first.candidate,
    candidate2: second.candidate,
  };
}

export function expectBytes(
  files: ReadonlyMap<string, Uint8Array>,
  expected: Record<string, string | readonly number[]>,
): void {
  expect(files.size).toBe(Object.keys(expected).length);
  for (const [name, value] of Object.entries(expected)) {
    const bytes = files.get(name);
    expect(bytes, `missing fixed-version bytes for ${name}`).toBeDefined();
    expect(Array.from(bytes!)).toEqual(Array.from(
      typeof value === 'string' ? new TextEncoder().encode(value) : value,
    ));
  }
}
