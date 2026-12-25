/** Neutral library observation and lock-coordinated L1 engine initialization. */
import { sleep, systemClock } from '../clock/index.js';
import { IGNORE_PATTERN, isFileNotFound } from '../fs/index.js';
import { formatErr, newUuid } from '../node-utils/index.js';
import {
  VersionEngineError,
  type VersionEngine,
} from '../version-engine/index.js';
import { emitVersionStoreBackendDiagnostic, emitVersionStoreInitFailed } from './audit-emit.js';
import {
  LIBRARY_STORE_DIR,
  LIBRARY_WORKSPACES_DIR,
  resolveLibrary,
} from './library-layout.js';
import {
  DEFAULT_VERSION_ENGINE_PROVIDER,
  VersionStoreError,
  type LibraryInspectionOptions,
  type RepositoryInspection,
  type ResolvedVersionStoreOptions,
} from './version-types.js';

export const VERSION_REPOSITORY_DESCRIPTOR = '.version-store-repository.json';
export const VERSION_INIT_LOCK = '.init.lock';
const VERSION_OPEN_WAIT_MS = 10_000;
const VERSION_OPEN_POLL_MS = 20;
export const INITIAL_VERSION_SUMMARY = 'version-store-initialize';

interface RepositoryDescriptor {
  readonly schema: 1;
  readonly repositoryId: string;
  readonly backend: 'version-engine';
  readonly state: 'initializing' | 'ready';
}

function failure(
  kind: 'engine_failure' | 'repository_absent' | 'repository_incompatible' | 'init_failed' | 'durability_unconfirmed',
  message: string,
  cause?: unknown,
  evidence: readonly string[] = [],
): VersionStoreError {
  return new VersionStoreError(kind, message, {
    cause,
    context: {
      stage: kind === 'engine_failure' ? 'observe' : 'open',
      evidence: cause === undefined ? evidence : [...evidence, formatErr(cause)],
      commit: { kind: 'not_applied' },
    },
  });
}

function mapObservationError(cause: unknown): VersionStoreError {
  if (cause instanceof VersionStoreError) return cause;
  return failure('engine_failure', `failed to observe version library: ${formatErr(cause)}`, cause);
}

async function readOptional(fs: ResolvedVersionStoreOptions['fs'], name: string): Promise<string | undefined> {
  try {
    return await fs.read(name);
  } catch (error) {
    if (isFileNotFound(error)) return undefined;
    throw error;
  }
}

function incompatible(reason: string, evidence: readonly string[] = []): RepositoryInspection {
  return { kind: 'incompatible', reason, evidence };
}

function parseDescriptor(raw: string): { descriptor?: RepositoryDescriptor; inspection?: RepositoryInspection } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    return { inspection: incompatible('library descriptor is not valid JSON', [formatErr(error)]) };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { inspection: incompatible('library descriptor is not an object') };
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some(key => !['schema', 'repositoryId', 'backend', 'state'].includes(key))) {
    return { inspection: incompatible('library descriptor contains unknown fields') };
  }
  if (record.schema !== 1 || record.backend !== 'version-engine') {
    return { inspection: incompatible('library descriptor schema or backend is unsupported') };
  }
  if (typeof record.repositoryId !== 'string' || record.repositoryId.length === 0 ||
    (record.state !== 'initializing' && record.state !== 'ready')) {
    return { inspection: { kind: 'incomplete', evidence: ['partial-library-descriptor'] } };
  }
  return { descriptor: record as unknown as RepositoryDescriptor };
}

async function inspectResolved(
  options: LibraryInspectionOptions | ResolvedVersionStoreOptions,
): Promise<{ inspection: RepositoryInspection; descriptor?: RepositoryDescriptor }> {
  const lib = 'storeDir' in options ? options : resolveLibrary(options);
  const provider = options.engineProvider ?? DEFAULT_VERSION_ENGINE_PROVIDER;
  let entries;
  try {
    entries = await lib.fs.list('.', { includeDirs: true });
  } catch (error) {
    if (isFileNotFound(error)) return { inspection: { kind: 'absent' } };
    throw mapObservationError(error);
  }
  const names = entries.map(entry => entry.name);
  const allowed = new Set([
    VERSION_REPOSITORY_DESCRIPTOR, LIBRARY_STORE_DIR, LIBRARY_WORKSPACES_DIR, VERSION_INIT_LOCK,
  ]);
  const foreign = names.filter(name => !allowed.has(name) && !name.startsWith(IGNORE_PATTERN));
  if (foreign.length > 0) {
    return { inspection: incompatible('library contains foreign entries', foreign) };
  }
  const transientWrites = names.filter(name => name.startsWith(IGNORE_PATTERN));
  if (transientWrites.length > 0) {
    if (names.includes(VERSION_INIT_LOCK)) {
      return {
        inspection: {
          kind: 'incomplete',
          evidence: ['initialization-atomic-write-in-progress', 'initialization-lock-present'],
        },
      };
    }
    return { inspection: incompatible('library contains foreign entries', transientWrites) };
  }

  let raw: string | undefined;
  try {
    raw = await readOptional(lib.fs, VERSION_REPOSITORY_DESCRIPTOR);
  } catch (error) {
    throw mapObservationError(error);
  }
  if (raw === undefined) {
    if (names.length === 0) return { inspection: { kind: 'absent' } };
    if (names.every(name => name === VERSION_INIT_LOCK)) {
      return { inspection: { kind: 'incomplete', evidence: ['initialization-lock-present'] } };
    }
    return { inspection: incompatible('library descriptor is missing', names) };
  }
  const parsed = parseDescriptor(raw);
  if (parsed.inspection !== undefined) return { inspection: parsed.inspection, descriptor: parsed.descriptor };
  const descriptor = parsed.descriptor;
  if (descriptor === undefined) return { inspection: { kind: 'incomplete', evidence: ['partial-library-descriptor'] } };
  if (descriptor.state === 'initializing') {
    return {
      descriptor,
      inspection: {
        kind: 'incomplete',
        evidence: [
          'initializing-library-descriptor',
          ...(names.includes(VERSION_INIT_LOCK) ? ['initialization-lock-present'] : []),
        ],
      },
    };
  }

  let store;
  try {
    store = await provider.inspectVersionStore({ storeDir: lib.storeDir, fs: lib.fs });
  } catch (error) {
    throw mapObservationError(error);
  }
  if (store.kind === 'ready') return { descriptor, inspection: { kind: 'ready', repositoryId: descriptor.repositoryId } };
  if (store.kind === 'incompatible') {
    return { descriptor, inspection: incompatible(store.reason, [store.reason]) };
  }
  return {
    descriptor,
    inspection: {
      kind: 'incomplete',
      evidence: [store.kind === 'absent' ? 'ready-descriptor-without-store' : store.reason],
    },
  };
}

/** Public neutral, audit-free and zero-write library observation. */
export async function inspectVersionRepository(
  options: LibraryInspectionOptions,
): Promise<RepositoryInspection> {
  try {
    return (await inspectResolved(options)).inspection;
  } catch (error) {
    throw mapObservationError(error);
  }
}

async function writeDescriptor(options: ResolvedVersionStoreOptions, descriptor: RepositoryDescriptor): Promise<void> {
  try {
    const receipt = await options.fs.writeAtomic(VERSION_REPOSITORY_DESCRIPTOR, JSON.stringify(descriptor));
    if (receipt.kind !== 'durable') {
      throw failure('durability_unconfirmed', 'library descriptor durability was not confirmed', receipt.error);
    }
  } catch (error) {
    if (error instanceof VersionStoreError) throw error;
    throw failure('init_failed', `failed to write library descriptor: ${formatErr(error)}`, error);
  }
}

async function openReady(options: ResolvedVersionStoreOptions): Promise<VersionEngine> {
  try {
    return await options.engineProvider.openVersionEngine({
      storeDir: options.storeDir,
      fs: options.engineFs,
      mode: 'existing',
      onDiagnostic: diagnostic => emitVersionStoreBackendDiagnostic(options.audit, {
        dir: options.repositoryDir,
        stage: diagnostic.stage,
        message: diagnostic.message,
      }),
    });
  } catch (cause) {
    if (cause instanceof VersionStoreError) throw cause;
    const kind = cause instanceof VersionEngineError
      ? cause.kind === 'store_absent' ? 'repository_absent'
        : cause.kind === 'durability_unconfirmed' ? 'durability_unconfirmed'
          : cause.kind === 'store_incomplete' || cause.kind === 'store_incompatible'
            ? 'repository_incompatible' : 'engine_failure'
      : 'engine_failure';
    throw failure(kind, `version library is not ready: ${formatErr(cause)}`, cause);
  }
}

async function acquireOrOpen(options: ResolvedVersionStoreOptions): Promise<VersionEngine | null> {
  const deadline = Date.now() + VERSION_OPEN_WAIT_MS;
  for (;;) {
    try {
      await options.fs.writeExclusive(VERSION_INIT_LOCK, newUuid());
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        throw failure('init_failed', `initialization lock acquire failed: ${formatErr(error)}`, error);
      }
    }
    const observed = await inspectResolved(options);
    if (observed.inspection.kind === 'ready') return openReady(options);
    if (observed.inspection.kind === 'incompatible') {
      throw failure('repository_incompatible', observed.inspection.reason, undefined, observed.inspection.evidence);
    }
    if (Date.now() >= deadline) {
      throw failure('init_failed', 'timed out waiting for library initialization; site preserved');
    }
    await sleep(systemClock, VERSION_OPEN_POLL_MS);
  }
}

/** Open a ready library or perform the explicit create-if-absent lifecycle. */
export async function openVersionRepository(options: ResolvedVersionStoreOptions): Promise<VersionEngine> {
  const observed = await inspectResolved(options);
  if (observed.inspection.kind === 'ready') return openReady(options);
  if (options.openMode === 'existing') {
    if (observed.inspection.kind === 'absent') throw failure('repository_absent', 'version library is absent');
    if (observed.inspection.kind === 'incompatible') {
      throw failure('repository_incompatible', observed.inspection.reason, undefined, observed.inspection.evidence);
    }
    throw failure('init_failed', 'version library initialization is incomplete', undefined, observed.inspection.evidence);
  }
  if (observed.inspection.kind === 'incompatible') {
    throw failure('repository_incompatible', observed.inspection.reason, undefined, observed.inspection.evidence);
  }

  const alreadyOpen = await acquireOrOpen(options);
  if (alreadyOpen !== null) return alreadyOpen;
  let primary: unknown;
  try {
    const current = await inspectResolved(options);
    if (current.inspection.kind === 'ready') return await openReady(options);
    if (current.inspection.kind === 'incompatible') {
      throw failure('repository_incompatible', current.inspection.reason, undefined, current.inspection.evidence);
    }
    const descriptor: RepositoryDescriptor = current.descriptor ?? {
      schema: 1,
      repositoryId: newUuid(),
      backend: 'version-engine',
      state: 'initializing',
    };
    if (current.descriptor === undefined) await writeDescriptor(options, descriptor);

    const engine = await options.engineProvider.openVersionEngine({
      storeDir: options.storeDir,
      fs: options.engineFs,
      mode: 'create-if-absent',
      onDiagnostic: diagnostic => emitVersionStoreBackendDiagnostic(options.audit, {
        dir: options.repositoryDir,
        stage: diagnostic.stage,
        message: diagnostic.message,
      }),
    });
    if ((await engine.readLatest()) === null) {
      const initialized = await engine.appendVersion({
        expected: null,
        tree: engine.emptyTree,
        summary: INITIAL_VERSION_SUMMARY,
        metadata: null,
      });
      if (initialized.kind !== 'applied') {
        throw failure('init_failed', `failed to initialize the linear version sequence: ${initialized.kind}`);
      }
    }
    await options.fs.ensureDir(LIBRARY_WORKSPACES_DIR);
    await writeDescriptor(options, { ...descriptor, state: 'ready' });
    return engine;
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    try {
      await options.fs.delete(VERSION_INIT_LOCK);
    } catch (releaseError) {
      if (primary !== undefined) {
        throw new VersionStoreError('init_failed', 'library initialization and lock release both failed', {
          cause: new AggregateError([primary, releaseError], 'initialization and lock release failed'),
          context: { stage: 'open', evidence: [formatErr(primary), formatErr(releaseError)], commit: { kind: 'not_applied' } },
        });
      }
      throw failure('init_failed', `initialization lock release failed: ${formatErr(releaseError)}`, releaseError);
    }
  }
}

export async function failVersionRepositoryOpen(
  options: ResolvedVersionStoreOptions,
  error: VersionStoreError,
): Promise<never> {
  emitVersionStoreInitFailed(options.audit, {
    dir: options.repositoryDir,
    kind: error.kind,
    reason: error.message,
  });
  throw error;
}
