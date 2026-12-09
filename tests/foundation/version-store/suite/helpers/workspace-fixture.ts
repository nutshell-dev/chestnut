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
  prefix: string,
  expectedPathRevision: VersionId | null,
  metadata = `metadata:${tag}`,
): Promise<PublishResult> {
  return store.publish({
    operationId: `${tag}-publish`,
    candidate,
    prefix,
    expectedPathRevision,
    metadata,
  });
}

export async function publishFiles(
  store: VersionStore,
  tag: string,
  prefix: string,
  files: Record<string, string | Buffer>,
  expectedPathRevision: VersionId | null,
): Promise<{ version: VersionId; candidate: VersionId; workspace: EditWorkspace }> {
  const { workspace, candidate } = await beginEdit(
    store,
    await store.readPublished(),
    tag,
    root => writeFiles(root, files),
  );
  const result = await publishCandidate(store, tag, candidate, prefix, expectedPathRevision);
  expect(result).toMatchObject({ kind: 'published' });
  return { version: await store.readPublished(), candidate, workspace };
}

/** Two immutable published versions and their path revisions for A2/A5 scenarios. */
export async function createVersionLineage(
  store: VersionStore,
  tag = 'lineage',
  prefix = 'skills/a',
): Promise<{
  v1: VersionId;
  v2: VersionId;
  revision1: VersionId;
  revision2: VersionId;
  candidate1: VersionId;
  candidate2: VersionId;
}> {
  const file = `${prefix}/SKILL.md`;
  const first = await publishFiles(store, `${tag}-v1`, prefix, { [file]: 'v1\n' }, null);
  const revision1 = await store.pathRevision(first.version, prefix);
  expect(revision1).not.toBeNull();
  const second = await publishFiles(
    store,
    `${tag}-v2`,
    prefix,
    { [file]: 'v2\n' },
    revision1,
  );
  const revision2 = await store.pathRevision(second.version, prefix);
  expect(revision2).not.toBeNull();
  return {
    v1: first.version,
    v2: second.version,
    revision1: revision1 as VersionId,
    revision2: revision2 as VersionId,
    candidate1: first.candidate,
    candidate2: second.candidate,
  };
}
