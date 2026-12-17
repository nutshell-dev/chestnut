/** A contract-tested, in-memory VersionStore world for EvolutionSystem module tests. */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isFileNotFound, type FileSystem } from '../../../../src/foundation/fs/index.js';
import { NodeFileSystem } from '../../../../src/foundation/fs/node-fs.js';
import { newUuid, sha256Hex } from '../../../../src/foundation/node-utils/index.js';
import type {
  VersionStoreAccess,
} from '../../../../src/core/evolution-system/version-store-access.js';
import {
  VersionStoreError,
  type EditWorkspace,
  type OperationId,
  type OperationInspection,
  type PublishResult,
  type RepositoryInspection,
  type RootPublishInput,
  type VersionHistoryEntry,
  type VersionId,
  type VersionStore,
  type VersionStoreArchive,
  type VersionStoreOptions,
  type LibraryInspectionOptions,
  type ArchiveOptions,
} from '../../../../src/foundation/version-store/index.js';

const MARKER = '.version-store-double.json';
type BeforeMethod = 'begin' | 'save' | 'publishRoot' | 'exportVersion' | 'openStore' | 'openArchive' | 'inspectRepository' | 'deleteLibrary';
type Call = { method: string; repositoryId?: string; operationId?: string };
type Files = Map<string, Buffer>;
interface Version { parent: VersionId | null; files: Files; operationId: string | null; committedAt: string }
interface Workspace { id: string; base: VersionId; tip: VersionId; path: string }
type Operation =
  | { kind: 'begin'; input: string; workspaceId: string }
  | { kind: 'save'; input: string; workspaceId: string; version: VersionId }
  | { kind: 'root_publish'; input: string; metadata: string; status: 'prepared' | 'completed'; result?: PublishResult };
interface Repo {
  id: string;
  versions: Map<VersionId, Version>;
  published: VersionId;
  operations: Map<OperationId, Operation>;
  workspaces: Map<string, Workspace>;
}

export interface VersionStoreWorld {
  access(): VersionStoreAccess;
  seedRepository(repositoryDir: string, files: Record<string, string>): Promise<{ repositoryId: string; version: VersionId }>;
  seedLegacyPool(repositoryDir: string, skills: Record<string, string>): Promise<{ repositoryId: string; version: VersionId }>;
  repo(repositoryDir: string): Promise<Pick<VersionStore,
    'readPublished' | 'history' | 'inspectOperation' | 'listPrefixes' | 'pathRevision' | 'exportVersion'>>;
  readonly calls: ReadonlyArray<Call>;
  readonly faults: {
    failBefore(method: BeforeMethod, error: unknown): void;
    failAfterApply(method: 'publishRoot', error: unknown | ((applied: { version: VersionId }) => unknown)): void;
  };
  assertNoPendingFaults(): void;
}

function libraryRepositoryDir(options: LibraryInspectionOptions): string {
  // 与 VersionStore 布局一致；替身不得导入其内部模块。
  return path.join(options.ownerRoot, 'version-store', options.libraryId, 'repository');
}

function failure(kind: ConstructorParameters<typeof VersionStoreError>[0], message: string, operationId?: string): VersionStoreError {
  return new VersionStoreError(kind, message, {
    context: { stage: 'double', operationId, evidence: [], commit: { kind: 'not_applied' } },
  });
}

function asVersion(value: string): VersionId { return value as VersionId; }
function cloneFiles(files: Files): Files {
  return new Map([...files].map(([name, bytes]) => [name, Buffer.from(bytes)]));
}
function sameFiles(left: Files, right: Files): boolean {
  return left.size === right.size && [...left].every(([name, bytes]) => right.get(name)?.equals(bytes) === true);
}
function versionId(parent: VersionId | null, files: Files, identity: string): VersionId {
  const entries = [...files].sort(([left], [right]) => left.localeCompare(right))
    .map(([name, bytes]) => `${name}\0${createHash('sha1').update(bytes).digest('hex')}`).join('\0');
  // The nonce distinguishes a saved candidate from its distinct root-publish commit.
  return asVersion(createHash('sha1').update(`${parent ?? ''}\0${entries}\0${identity}`).digest('hex'));
}
function prefixFiles(version: Version, prefix: string): Files {
  const start = `${prefix}/`;
  return new Map([...version.files].filter(([name]) => name.startsWith(start))
    .map(([name, bytes]) => [name.slice(start.length), bytes]));
}
function changedPrefix(version: Version, parent: Version | undefined, prefix: string): boolean {
  const current = prefixFiles(version, prefix);
  return parent === undefined ? current.size > 0 : !sameFiles(current, prefixFiles(parent, prefix));
}
async function readTree(root: string, relative = ''): Promise<Files> {
  const result: Files = new Map();
  const directory = path.join(root, relative);
  let entries;
  try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result;
    throw error;
  }
  for (const entry of entries) {
    const rel = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      for (const [name, bytes] of await readTree(root, rel)) result.set(name, bytes);
    } else if (entry.isFile()) {
      result.set(rel, await fs.readFile(path.join(root, rel)));
    } else {
      throw failure('unsupported_entry', `version-store double cannot materialize ${rel}`);
    }
  }
  return result;
}
async function writeTree(root: string, files: Files): Promise<void> {
  for (const [name, bytes] of files) {
    const destination = path.join(root, ...name.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes);
  }
}

export function createVersionStoreWorld(): VersionStoreWorld {
  const repos = new Map<string, Repo>();
  const calls: Call[] = [];
  const before = new Map<BeforeMethod, unknown>();
  let afterPublish: unknown | ((applied: { version: VersionId }) => unknown);
  let hasAfterPublish = false;

  function takeBefore(method: BeforeMethod, repositoryId?: string, operationId?: string): void {
    calls.push({ method, ...(repositoryId === undefined ? {} : { repositoryId }),
      ...(operationId === undefined ? {} : { operationId }) });
    if (before.has(method)) {
      const error = before.get(method);
      before.delete(method);
      throw error;
    }
  }
  function claim(repo: Repo, operation: Operation): Operation {
    const existing = repo.operations.get(operation.kind === 'begin' || operation.kind === 'save'
      ? JSON.parse(operation.input).operationId as string : JSON.parse(operation.input).operationId as string);
    if (existing === undefined) {
      const operationId = JSON.parse(operation.input).operationId as string;
      repo.operations.set(operationId, operation);
      return operation;
    }
    if (existing.kind !== operation.kind || existing.input !== operation.input) {
      throw failure('invalid_argument', 'operationId was reused with a different kind or input', JSON.parse(operation.input).operationId);
    }
    return existing;
  }
  function requireVersion(repo: Repo, version: VersionId): Version {
    const found = repo.versions.get(version);
    if (found === undefined) throw failure('unknown_version', `unknown version: ${version}`);
    return found;
  }
  async function readMarker(repositoryDir: string, repositoryFs: FileSystem): Promise<RepositoryInspection> {
    let raw: string;
    try { raw = await repositoryFs.read(MARKER); } catch (error) {
      if (isFileNotFound(error)) return { kind: 'absent' };
      throw error;
    }
    try {
      const value = JSON.parse(raw) as { schema?: unknown; kind?: unknown; repositoryId?: unknown };
      if (value.schema !== 1 || value.kind !== 'version-store-double' || typeof value.repositoryId !== 'string'
          || !repos.has(value.repositoryId)) {
        return { kind: 'incompatible', reason: 'invalid or unknown VersionStore double marker', evidence: [MARKER] };
      }
      return { kind: 'ready', repositoryId: value.repositoryId };
    } catch (error) {
      return { kind: 'incompatible', reason: 'VersionStore double marker is not valid JSON', evidence: [String(error)] };
    }
  }
  async function writeMarker(repositoryDir: string, repositoryFs: FileSystem, repositoryId: string): Promise<void> {
    await repositoryFs.ensureDir('.');
    const receipt = await repositoryFs.writeAtomic(MARKER, JSON.stringify({
      schema: 1, kind: 'version-store-double', repositoryId,
    }, null, 2));
    if (receipt.kind !== 'durable') throw failure('persistence_unconfirmed', 'double marker write was not durable');
  }
  function emptyRepo(): Repo {
    const id = newUuid();
    const version = versionId(null, new Map(), 'initial');
    return {
      id,
      versions: new Map([[version, { parent: null, files: new Map(), operationId: null, committedAt: new Date().toISOString() }]]),
      published: version,
      operations: new Map(),
      workspaces: new Map(),
    };
  }
  async function openStore(options: VersionStoreOptions): Promise<VersionStore> {
    takeBefore('openStore');
    const repositoryDir = libraryRepositoryDir(options);
    const repositoryFs = options.fsFactory(repositoryDir);
    let inspection = await readMarker(repositoryDir, repositoryFs);
    if (inspection.kind === 'absent') {
      if (options.openMode === 'existing') {
        throw failure('repository_absent', `repository is absent: ${repositoryDir}`);
      }
      const repo = emptyRepo();
      repos.set(repo.id, repo);
      await writeMarker(repositoryDir, repositoryFs, repo.id);
      inspection = { kind: 'ready', repositoryId: repo.id };
    }
    if (inspection.kind !== 'ready') throw failure('repository_incompatible', `repository is ${inspection.kind}`);
    const repo = repos.get(inspection.repositoryId);
    if (repo === undefined) throw failure('repository_incompatible', 'double repository is unknown');
    return storeFor(repo, path.join(path.dirname(repositoryDir), 'workspaces'));
  }
  function readOnly(repo: Repo): VersionStoreArchive {
    return {
      readPublished: async () => repo.published,
      pathRevision: async (version, prefix) => {
        let current: VersionId | null = version;
        while (current !== null) {
          const item = requireVersion(repo, current);
          const parent = item.parent === null ? undefined : requireVersion(repo, item.parent);
          if (changedPrefix(item, parent, prefix)) return current;
          current = item.parent;
        }
        return null;
      },
      listPrefixes: async version => [...new Set([...requireVersion(repo, version).files.keys()]
        .filter(name => name.includes('/')).map(name => name.split('/')[0]))].sort(),
      history: async prefix => {
        const result: VersionHistoryEntry[] = [];
        let current: VersionId | null = repo.published;
        while (current !== null) {
          const item = requireVersion(repo, current);
          const parent = item.parent === null ? undefined : requireVersion(repo, item.parent);
          if (changedPrefix(item, parent, prefix)) {
            result.push({ version: current, operationId: item.operationId, committedAt: item.committedAt });
          }
          current = item.parent;
        }
        return result;
      },
      exportVersion: async (version, prefix, destination) => {
        takeBefore('exportVersion', repo.id);
        const files = prefixFiles(requireVersion(repo, version), prefix);
        if (files.size === 0) throw failure('not_found', `prefix is absent: ${prefix}`);
        await writeTree(destination, files);
      },
      inspectOperation: async operationId => inspect(repo, operationId),
    };
  }
  function inspect(repo: Repo, operationId: string): OperationInspection {
    const operation = repo.operations.get(operationId);
    if (operation === undefined) return { kind: 'unknown', operationId };
    if (operation.kind === 'begin') {
      const workspace = repo.workspaces.get(operation.workspaceId);
      if (workspace === undefined) throw failure('record_corrupt', 'begin operation lacks its workspace', operationId);
      return { kind: 'workspace', operationId, workspaceId: workspace.id, path: workspace.path, base: workspace.base };
    }
    if (operation.kind === 'save') {
      return {
        kind: 'save', operationId, status: 'completed', workspaceId: operation.workspaceId, version: operation.version,
      };
    }
    return {
      kind: 'root_publish', operationId, status: operation.status,
      ...(operation.result === undefined ? {} : { result: operation.result }), metadata: operation.metadata,
    };
  }

  function storeFor(repo: Repo, workspaceParent: string): VersionStore {
    const readonly = readOnly(repo);
    return {
      ...readonly,
      begin: async input => {
        takeBefore('begin', repo.id, input.operationId);
        requireVersion(repo, input.base);
        const inputJson = JSON.stringify({ kind: 'begin', operationId: input.operationId, base: input.base });
        const existing = claim(repo, { kind: 'begin', input: inputJson, workspaceId: '' });
        const workspaceId = `ws-${sha256Hex(`begin:${input.operationId}`).slice(0, 24)}`;
        if (existing.kind !== 'begin') throw new Error('double operation invariant');
        let workspace = repo.workspaces.get(workspaceId);
        if (workspace === undefined) {
          workspace = { id: workspaceId, base: input.base, tip: input.base, path: path.join(workspaceParent, workspaceId) };
          await fs.mkdir(workspace.path, { recursive: true });
          await writeTree(workspace.path, requireVersion(repo, input.base).files);
          repo.workspaces.set(workspaceId, workspace);
        }
        const stored = repo.operations.get(input.operationId);
        if (stored?.kind === 'begin' && stored.workspaceId === '') stored.workspaceId = workspaceId;
        return { id: workspace.id, base: workspace.base, path: workspace.path };
      },
      save: async input => {
        takeBefore('save', repo.id, input.operationId);
        const workspace = repo.workspaces.get(input.workspaceId);
        if (workspace === undefined) throw failure('unknown_workspace', `unknown workspace: ${input.workspaceId}`, input.operationId);
        const inputJson = JSON.stringify({
          kind: 'save', operationId: input.operationId, workspaceId: input.workspaceId, message: input.message,
        });
        const existing = repo.operations.get(input.operationId);
        if (existing !== undefined) {
          if (existing.kind !== 'save' || existing.input !== inputJson) {
            throw failure('invalid_argument', 'operationId was reused with a different kind or input', input.operationId);
          }
          return existing.version;
        }
        const files = await readTree(workspace.path);
        const base = requireVersion(repo, workspace.tip);
        const version = sameFiles(base.files, files)
          ? workspace.tip : versionId(workspace.tip, files, `save:${input.operationId}`);
        if (!repo.versions.has(version)) {
          repo.versions.set(version, {
            parent: workspace.tip, files: cloneFiles(files), operationId: input.operationId, committedAt: new Date().toISOString(),
          });
        }
        repo.operations.set(input.operationId, {
          kind: 'save', input: inputJson, workspaceId: input.workspaceId, version,
        });
        workspace.tip = version;
        return version;
      },
      publish: async () => {
        throw new Error('version-store double: publish is outside the domain-protocol contract');
      },
      publishRoot: async input => publishRoot(repo, input),
    };
  }
  async function publishRoot(repo: Repo, input: RootPublishInput): Promise<PublishResult> {
    takeBefore('publishRoot', repo.id, input.operationId);
    requireVersion(repo, input.candidate);
    requireVersion(repo, input.expected);
    const inputJson = JSON.stringify({
      kind: 'root_publish', operationId: input.operationId,
      candidate: input.candidate, expected: input.expected, metadata: input.metadata,
    });
    const prior = repo.operations.get(input.operationId);
    if (prior !== undefined) {
      if (prior.kind !== 'root_publish' || prior.input !== inputJson) {
        throw failure('invalid_argument', 'operationId was reused with a different kind or input', input.operationId);
      }
      if (prior.status === 'completed' && prior.result !== undefined) return prior.result;
    }
    const operation: Operation = prior ?? {
      kind: 'root_publish', input: inputJson, metadata: input.metadata, status: 'prepared',
    };
    if (prior === undefined) repo.operations.set(input.operationId, operation);
    if (operation.kind !== 'root_publish') throw new Error('double operation invariant');
    const candidate = requireVersion(repo, input.candidate);
    if (input.candidate !== input.expected && candidate.parent !== input.expected) {
      throw failure('invalid_argument', 'root publish candidate must have expected as its sole parent', input.operationId);
    }
    let result: PublishResult;
    if (repo.published !== input.expected) {
      result = { kind: 'conflict', current: repo.published, retainedCandidate: input.candidate };
    } else if (input.candidate === input.expected
        || sameFiles(candidate.files, requireVersion(repo, input.expected).files)) {
      result = { kind: 'published', version: input.expected };
    } else {
      const version = versionId(input.expected, candidate.files, `publish:${input.operationId}`);
      if (!repo.versions.has(version)) {
        repo.versions.set(version, {
          parent: input.expected, files: cloneFiles(candidate.files), operationId: input.operationId,
          committedAt: new Date().toISOString(),
        });
      }
      repo.published = version;
      result = { kind: 'published', version };
    }
    operation.status = 'completed';
    operation.result = result;
    if (hasAfterPublish && result.kind === 'published') {
      const injected = afterPublish;
      afterPublish = undefined;
      hasAfterPublish = false;
      throw typeof injected === 'function' ? injected({ version: result.version }) : injected;
    }
    return result;
  }
  async function repositoryId(repositoryDir: string): Promise<string> {
    const inspection = await readMarker(repositoryDir, new NodeFileSystem({ baseDir: repositoryDir }));
    if (inspection.kind !== 'ready') throw failure('repository_absent', `double repository is not ready: ${repositoryDir}`);
    return inspection.repositoryId;
  }
  async function seedRepository(repositoryDir: string, files: Record<string, string>): Promise<{ repositoryId: string; version: VersionId }> {
    const repositoryFs = new NodeFileSystem({ baseDir: repositoryDir });
    if ((await readMarker(repositoryDir, repositoryFs)).kind !== 'absent') {
      throw failure('invalid_argument', `double repository already exists: ${repositoryDir}`);
    }
    const repo = emptyRepo();
    const initialVersion = repo.published;
    const content: Files = new Map(Object.entries(files).map(([name, body]) => [name, Buffer.from(body)]));
    const version = versionId(null, content, 'seed');
    repo.versions.set(version, { parent: null, files: content, operationId: null, committedAt: new Date().toISOString() });
    repo.published = version;
    repo.versions.delete(initialVersion);
    repos.set(repo.id, repo);
    await writeMarker(repositoryDir, repositoryFs, repo.id);
    return { repositoryId: repo.id, version };
  }
  return {
    access: () => ({
      inspectRepository: async options => {
        takeBefore('inspectRepository');
        const repositoryDir = libraryRepositoryDir(options);
        return readMarker(repositoryDir, options.fsFactory(repositoryDir));
      },
      openStore,
      deleteLibrary: async options => {
        takeBefore('deleteLibrary');
        const repositoryDir = libraryRepositoryDir(options);
        const inspection = await readMarker(repositoryDir, options.fsFactory(repositoryDir));
        if (inspection.kind === 'absent') {
          throw failure('repository_absent', `library does not exist: ${options.libraryId}`);
        }
        if (inspection.kind === 'ready') repos.delete(inspection.repositoryId);
        await fs.rm(path.dirname(repositoryDir), { recursive: true, force: true });
      },
      openArchive: async (options: ArchiveOptions) => {
        const id = await repositoryId(options.repositoryDir);
        takeBefore('openArchive', id);
        const repo = repos.get(id)!;
        return readOnly(repo);
      },
    }),
    seedRepository,
    seedLegacyPool: async (repositoryDir, skills) => seedRepository(repositoryDir,
      Object.fromEntries(Object.entries(skills).map(([name, body]) => [`${name}/SKILL.md`, body]))),
    repo: async repositoryDir => {
      const id = await repositoryId(repositoryDir);
      return readOnly(repos.get(id)!);
    },
    calls,
    faults: {
      failBefore: (method, error) => { before.set(method, error); },
      failAfterApply: (method, error) => {
        if (method !== 'publishRoot') throw new Error('only publishRoot supports failAfterApply');
        afterPublish = error;
        hasAfterPublish = true;
      },
    },
    assertNoPendingFaults: () => {
      if (before.size > 0 || hasAfterPublish) {
        throw new Error(`version-store double has pending faults: ${[...before.keys()].join(',')}${hasAfterPublish ? ' publishRoot(afterApply)' : ''}`);
      }
    },
  };
}
