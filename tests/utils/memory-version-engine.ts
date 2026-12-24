import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type {
  AppendVersionResult,
  InspectVersionStoreInput,
  OpenReadonlyVersionEngineInput,
  OpenVersionEngineInput,
  ReadonlyVersionEngine,
  SlotCasResult,
  SlotRecord,
  StorageStats,
  StoreInspection,
  TreeEntry,
  TreeId,
  VersionEngine,
  VersionEngineDiagnostic,
  VersionEngineErrorKind,
  VersionId,
  VersionRecord,
} from '../../src/foundation/version-engine/index.js';
import { VersionEngineError } from '../../src/foundation/version-engine/index.js';

/**
 * L6 Test zero-subprocess VersionEngine substitute.
 *
 * Holds trees/versions/slots in per-world in-memory state while reading and
 * materializing real caller-provided directories on disk. Never spawns git or
 * any child process, and never imports ProcessExec.
 */

interface MemoryTreeEntry {
  readonly kind: 'file' | 'executable' | 'symlink' | 'directory';
  readonly data?: Uint8Array;
  readonly target?: string;
  readonly size?: number;
}

interface StoredSlot {
  readonly revision: string;
  readonly payload: Uint8Array;
  readonly retainedTrees: readonly TreeId[];
}

interface MemoryStoreState {
  status: 'initializing' | 'ready';
  readonly emptyTree: TreeId;
  readonly trees: Map<string, Map<string, MemoryTreeEntry>>;
  readonly chain: VersionRecord[];
  readonly byVersionId: Map<string, VersionRecord>;
  readonly slots: Map<string, StoredSlot>;
  seq: number;
  readonly listeners: Set<(diagnostic: VersionEngineDiagnostic) => void>;
}

export interface MemoryVersionEngineWorld {
  readonly inspectVersionStore: (input: InspectVersionStoreInput) => Promise<StoreInspection>;
  readonly openVersionEngine: (input: OpenVersionEngineInput) => Promise<VersionEngine>;
  readonly openReadonlyVersionEngine: (input: OpenReadonlyVersionEngineInput) => Promise<ReadonlyVersionEngine>;
  readonly seedIncompleteStore: (storeDir: string) => Promise<void>;
  readonly emitTestDiagnostic: (storeDir: string, diagnostic: VersionEngineDiagnostic) => void;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function failInput(kind: VersionEngineErrorKind, message: string, stage: string): VersionEngineError {
  return new VersionEngineError(kind, message, { stage, outcome: 'not_applied' });
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function assertSlotName(slot: string, stage: string): void {
  if (typeof slot !== 'string' || slot.length < 1 || slot.length > 256) {
    throw failInput('invalid_input', 'Slot name must be 1..256 chars', stage);
  }
  if (slot.trim() !== slot || hasControlChars(slot)) {
    throw failInput('invalid_input', 'Slot name has invalid whitespace or control characters', stage);
  }
}

function normalizeRelPath(relPath: string, stage: string): string {
  if (typeof relPath !== 'string' || relPath.length === 0 || relPath.includes('\0')) {
    throw failInput('invalid_input', 'Tree path must be a non-empty string without NUL', stage);
  }
  const unified = relPath.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) {
    throw failInput('unsafe_path', 'Tree path must be relative', stage);
  }
  const segments = unified.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw failInput('unsafe_path', 'Tree path has forbidden segment', stage);
    }
  }
  return segments.join('/');
}

function assertLinkTarget(linkRelPath: string, target: string, stage: string): void {
  if (typeof target !== 'string' || target.length === 0) {
    throw failInput('invalid_input', 'Symlink target must be non-empty', stage);
  }
  if (target.includes('\0')) throw failInput('unsafe_path', 'Symlink target has NUL', stage);
  const norm = target.replace(/\\/g, '/');
  if (norm.startsWith('/') || /^[A-Za-z]:/.test(norm)) {
    throw failInput('unsafe_path', 'Symlink target must be relative', stage);
  }
  const linkDir = path.posix.dirname(linkRelPath.replace(/\\/g, '/'));
  const resolved = path.posix.normalize(path.posix.join(linkDir === '.' ? '' : linkDir, norm));
  if (resolved === '..' || resolved.startsWith('../') || resolved.startsWith('/')) {
    throw failInput('unsafe_path', 'Symlink target escapes root directory', stage);
  }
}

function globToRegExp(pattern: string): RegExp {
  const body = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}$`);
}

function matchesExclude(relPath: string, isDirectory: boolean, patterns: readonly string[]): boolean {
  const segments = relPath.split('/');
  for (const raw of patterns) {
    if (typeof raw !== 'string') continue;
    let p = raw.trim().replace(/\\/g, '/');
    while (p.startsWith('./')) p = p.slice(2);
    if (p.length === 0) continue;
    if (p.endsWith('/')) {
      const body = p.replace(/\/+$/, '');
      if (body.length === 0) continue;
      if (body.includes('*')) {
        const regex = globToRegExp(body);
        const directoryPrefixes = segments.slice(0, isDirectory ? segments.length : -1)
          .map((_, index, all) => all.slice(0, index + 1).join('/'));
        if (directoryPrefixes.some(prefix => regex.test(prefix))) return true;
        continue;
      }
      if (relPath.startsWith(`${body}/`) || relPath.includes(`/${body}/`)) return true;
      if (isDirectory && (relPath === body || relPath.endsWith(`/${body}`))) return true;
      continue;
    }
    if (p.includes('*')) {
      const regex = globToRegExp(p);
      if (regex.test(relPath) || (!p.includes('/') && regex.test(segments[segments.length - 1]))) return true;
      continue;
    }
    if (
      relPath === p
      || relPath.startsWith(`${p}/`)
      || relPath.endsWith(`/${p}`)
      || relPath.includes(`/${p}/`)
    ) {
      return true;
    }
  }
  return false;
}

function assertPositiveLimit(value: number | undefined, field: string, stage: string): void {
  if (value === undefined) return;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw failInput('invalid_input', `${field} must be a positive integer`, stage);
  }
}

function computeTreeId(entries: ReadonlyMap<string, MemoryTreeEntry>): TreeId {
  const parts: string[] = [];
  const paths = Array.from(entries.keys()).sort(compareStrings);
  for (const p of paths) {
    const e = entries.get(p)!;
    const contentHash = e.kind === 'symlink'
      ? sha256Hex(e.target ?? '')
      : e.data !== undefined ? sha256Hex(e.data) : '';
    parts.push(`${p}\0${e.kind}\0${e.size ?? 0}\0${contentHash}`);
  }
  return sha256Hex(parts.join('\x01')) as TreeId;
}

function toPublicEntry(pathKey: string, e: MemoryTreeEntry): TreeEntry {
  if (e.kind === 'directory') return { path: pathKey, kind: 'directory' };
  if (e.kind === 'symlink') return { path: pathKey, kind: 'symlink' };
  return { path: pathKey, kind: e.kind, size: e.size ?? e.data?.length ?? 0 };
}

export function createMemoryVersionEngineWorld(): MemoryVersionEngineWorld {
  const stores = new Map<string, MemoryStoreState>();
  const EMPTY_TREE_ID = sha256Hex('memory-version-engine:empty-tree:v1') as TreeId;

  function newStoreState(status: 'initializing' | 'ready'): MemoryStoreState {
    const emptyEntries = new Map<string, MemoryTreeEntry>();
    const trees = new Map<string, Map<string, MemoryTreeEntry>>();
    trees.set(EMPTY_TREE_ID, emptyEntries);
    return {
      status,
      emptyTree: EMPTY_TREE_ID,
      trees,
      chain: [],
      byVersionId: new Map(),
      slots: new Map(),
      seq: 0,
      listeners: new Set(),
    };
  }

  function safeNotify(state: MemoryStoreState, diagnostic: VersionEngineDiagnostic): void {
    for (const listener of state.listeners) {
      try {
        listener(diagnostic);
      } catch {
        // Diagnostic listener errors never overturn memory store outcomes.
        continue;
      }
    }
  }

  async function inspectVersionStore(input: InspectVersionStoreInput): Promise<StoreInspection> {
    const key = path.resolve(input.storeDir);
    if (!fs.existsSync(key)) return { kind: 'absent' };
    const st = fs.lstatSync(key);
    if (!st.isDirectory()) return { kind: 'incompatible', reason: 'store path is not a directory' };
    const state = stores.get(key);
    if (state?.status === 'initializing') {
      return { kind: 'incomplete', reason: 'store initialization did not complete' };
    }
    const names = fs.readdirSync(key);
    if (names.length === 0) {
      return state?.status === 'ready' ? { kind: 'ready' } : { kind: 'absent' };
    }
    return state?.status === 'ready'
      ? { kind: 'ready' }
      : { kind: 'incompatible', reason: 'unrecognized non-empty directory' };
  }

  function storeErrorFor(insp: StoreInspection): VersionEngineError {
    const kind = insp.kind === 'absent'
      ? 'store_absent'
      : insp.kind === 'incomplete'
        ? 'store_incomplete'
        : 'store_incompatible';
    const detail = 'reason' in insp ? `: ${insp.reason}` : '';
    return new VersionEngineError(kind, `Version store is ${insp.kind}${detail}`, {
      stage: 'open',
      outcome: 'not_applied',
    });
  }

  function latestId(state: MemoryStoreState): VersionId | null {
    return state.chain.length === 0 ? null : state.chain[state.chain.length - 1].id;
  }

  function readSlotCopy(state: MemoryStoreState, slot: string): SlotRecord | null {
    const rec = state.slots.get(slot);
    if (!rec) return null;
    return {
      revision: rec.revision,
      payload: new Uint8Array(rec.payload),
      retainedTrees: [...rec.retainedTrees],
    };
  }

  function requireTree(state: MemoryStoreState, tree: string, stage: string): Map<string, MemoryTreeEntry> {
    const entries = typeof tree === 'string' ? state.trees.get(tree) : undefined;
    if (!entries) {
      throw failInput('unknown_id', 'Unknown tree identifier', stage);
    }
    return entries;
  }

  function buildReadonly(state: MemoryStoreState): ReadonlyVersionEngine {
    return {
      emptyTree: state.emptyTree,
      materializeTree: async ({ tree, prefix, destination }) => {
        const stage = 'materialize_tree';
        const entries = requireTree(state, tree, stage);
        if (typeof destination !== 'string' || destination.length === 0) {
          throw failInput('invalid_input', 'destination must be non-empty', stage);
        }
        let normPrefix: string | undefined;
        if (prefix !== undefined) {
          normPrefix = normalizeRelPath(prefix, stage);
          if (entries.get(normPrefix)?.kind !== 'directory') {
            throw failInput('unknown_id', 'Requested prefix is not a directory in the given tree', stage);
          }
        }

        const toWrite: Array<{ rel: string; entry: MemoryTreeEntry }> = [];
        for (const [p, e] of entries) {
          if (e.kind === 'directory') continue;
          if (normPrefix !== undefined && !p.startsWith(`${normPrefix}/`)) continue;
          const rel = normPrefix !== undefined ? p.slice(normPrefix.length + 1) : p;
          toWrite.push({ rel, entry: e });
        }

        fs.mkdirSync(destination, { recursive: true });
        // Pre-validate every symlink target before writing anything.
        for (const { rel, entry } of toWrite) {
          if (entry.kind === 'symlink') assertLinkTarget(rel, entry.target ?? '', stage);
        }
        for (const { rel, entry } of toWrite) {
          const full = path.join(destination, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          if (entry.kind === 'symlink') {
            try {
              fs.lstatSync(full);
              fs.unlinkSync(full);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
            fs.symlinkSync(entry.target!, full);
          } else {
            fs.writeFileSync(full, entry.data ?? new Uint8Array(0));
            fs.chmodSync(full, entry.kind === 'executable' ? 0o755 : 0o644);
          }
        }
      },
      listEntries: async ({ tree, prefix }) => {
        const stage = 'list_entries';
        const entries = requireTree(state, tree, stage);
        const normPrefix = prefix !== undefined ? normalizeRelPath(prefix, stage) : undefined;
        const out: TreeEntry[] = [];
        for (const [p, e] of entries) {
          if (normPrefix !== undefined && p !== normPrefix && !p.startsWith(`${normPrefix}/`)) continue;
          out.push(toPublicEntry(p, e));
        }
        out.sort((a, b) => compareStrings(a.path, b.path));
        return out;
      },
      readFiles: async ({ tree, paths }) => {
        const stage = 'read_files';
        const entries = requireTree(state, tree, stage);
        const result = new Map<string, Uint8Array>();
        for (const original of paths) {
          const norm = normalizeRelPath(original, stage);
          const e = entries.get(norm);
          if (!e || e.kind === 'directory') {
            throw failInput('unknown_id', 'Requested path does not exist in tree', stage);
          }
          if (e.kind === 'symlink') {
            result.set(original, new Uint8Array(Buffer.from(e.target ?? '', 'utf8')));
          } else {
            result.set(original, new Uint8Array(e.data ?? new Uint8Array(0)));
          }
        }
        return result;
      },
      diffTrees: async ({ from, to }) => {
        const stage = 'diff_trees';
        const fromEntries = requireTree(state, from, stage);
        const toEntries = requireTree(state, to, stage);
        const out: Array<{ path: string; change: 'added' | 'modified' | 'deleted' }> = [];
        const allPaths = new Set([...fromEntries.keys(), ...toEntries.keys()]);
        for (const p of allPaths) {
          const a = fromEntries.get(p);
          const b = toEntries.get(p);
          if (a?.kind === 'directory' || b?.kind === 'directory') continue;
          if (!a && b) out.push({ path: p, change: 'added' });
          else if (a && !b) out.push({ path: p, change: 'deleted' });
          else if (a && b) {
            const changed = a.kind !== b.kind
              || (a.kind === 'symlink' && a.target !== b.target)
              || ((a.kind === 'file' || a.kind === 'executable')
                && b.data !== undefined && a.data !== undefined
                && !bytesEqual(a.data, b.data));
            if (changed) out.push({ path: p, change: 'modified' });
          }
        }
        out.sort((a, b) => compareStrings(a.path, b.path));
        return out;
      },
      readLatest: async () => {
        const last = state.chain[state.chain.length - 1];
        return last ? { ...last } : null;
      },
      getVersion: async (id) => {
        const rec = typeof id === 'string' ? state.byVersionId.get(id) : undefined;
        return rec ? { ...rec } : null;
      },
      listVersions: async (input) => {
        assertPositiveLimit(input?.limit, 'limit', 'list_versions');
        const newestFirst = [...state.chain].reverse();
        const limited = input?.limit !== undefined ? newestFirst.slice(0, input.limit) : newestFirst;
        return limited.map(v => ({ ...v }));
      },
      readSlot: async (slot) => {
        assertSlotName(slot, 'read_slot');
        return readSlotCopy(state, slot);
      },
      stats: async () => {
        let storeBytes = 0;
        for (const entries of state.trees.values()) {
          for (const e of entries.values()) storeBytes += e.data?.length ?? 0;
        }
        for (const slot of state.slots.values()) storeBytes += slot.payload.length;
        return {
          storeBytes,
          uncompactedObjectCount: state.chain.length + state.slots.size,
          compactedBytes: 0,
          compactedSegmentCount: 0,
        } satisfies StorageStats;
      },
    };
  }

  async function openVersionEngine(input: OpenVersionEngineInput): Promise<VersionEngine> {
    const key = path.resolve(input.storeDir);
    const inspection = await inspectVersionStore(input);
    if (input.mode === 'existing' && inspection.kind !== 'ready') {
      throw storeErrorFor(inspection);
    }
    if (inspection.kind === 'incompatible') {
      throw storeErrorFor(inspection);
    }

    let state = stores.get(key);
    if (!state || inspection.kind === 'absent' || inspection.kind === 'incomplete') {
      fs.mkdirSync(key, { recursive: true });
      state = newStoreState('ready');
      stores.set(key, state);
    } else {
      state.status = 'ready';
    }

    if (input.onDiagnostic) {
      state.listeners.add(input.onDiagnostic);
      safeNotify(state, { stage: 'open', message: 'memory version store ready' });
    }

    const ro = buildReadonly(state);
    return {
      ...ro,
      captureDirectory: async ({ sourceDir, excludePatterns }) => {
        const stage = 'capture_directory';
        if (typeof sourceDir !== 'string' || sourceDir.length === 0 || !fs.existsSync(sourceDir) || !fs.lstatSync(sourceDir).isDirectory()) {
          throw failInput('invalid_input', 'sourceDir must be an existing directory', stage);
        }
        const patterns = excludePatterns ?? [];
        const entries = new Map<string, MemoryTreeEntry>();

        const addAncestors = (rel: string): void => {
          const segs = rel.split('/');
          for (let i = 1; i < segs.length; i++) {
            const dirPath = segs.slice(0, i).join('/');
            if (!entries.has(dirPath)) {
              entries.set(dirPath, { kind: 'directory' });
            }
          }
        };

        const walk = (dirAbs: string, relDir: string): void => {
          for (const name of fs.readdirSync(dirAbs).sort(compareStrings)) {
            if (name === '.git') continue;
            const full = path.join(dirAbs, name);
            const rel = relDir.length === 0 ? name : `${relDir}/${name}`;
            const lst = fs.lstatSync(full);
            if (lst.isDirectory()) {
              if (matchesExclude(rel, true, patterns)) continue;
              walk(full, rel);
              continue;
            }
            if (matchesExclude(rel, false, patterns)) continue;
            if (lst.isSymbolicLink()) {
              const target = fs.readlinkSync(full);
              assertLinkTarget(rel, target, stage);
              entries.set(rel, { kind: 'symlink', target, size: Buffer.byteLength(target) });
              addAncestors(rel);
            } else if (lst.isFile()) {
              const data = new Uint8Array(fs.readFileSync(full));
              const kind = (lst.mode & 0o111) !== 0 ? 'executable' : 'file';
              entries.set(rel, { kind, data, size: data.length });
              addAncestors(rel);
            } else {
              throw failInput('unsupported_entry', 'Unsupported special file entry', stage);
            }
          }
        };

        walk(sourceDir, '');
        const hasBlobs = Array.from(entries.values()).some(e => e.kind !== 'directory');
        if (!hasBlobs) return state.emptyTree;
        const treeId = computeTreeId(entries);
        if (!state.trees.has(treeId)) state.trees.set(treeId, entries);
        return treeId;
      },
      appendVersion: async ({ expected, tree, summary, metadata, slotGuards }): Promise<AppendVersionResult> => {
        const stage = 'append_version';
        if (typeof summary !== 'string') throw failInput('invalid_input', 'summary must be a string', stage);
        const meta = metadata ?? null;
        if (meta !== null && typeof meta !== 'string') {
          throw failInput('invalid_input', 'metadata must be a string or null', stage);
        }
        requireTree(state, tree, stage);
        if (expected !== null && !state.byVersionId.has(expected)) {
          throw failInput('unknown_id', 'Expected parent version does not exist', stage);
        }

        const currentHead = latestId(state);
        if (expected !== currentHead) return { kind: 'mismatch', current: currentHead };

        for (const guard of slotGuards ?? []) {
          assertSlotName(guard.slot, stage);
          const currentSlotRev = state.slots.get(guard.slot)?.revision ?? null;
          if (currentSlotRev !== guard.expectedRevision) {
            return { kind: 'mismatch', current: latestId(state) };
          }
        }

        const createdAt = new Date().toISOString();
        state.seq += 1;
        const id = sha256Hex(`version:${state.seq}:${tree}:${expected ?? ''}:${createdAt}`) as VersionId;
        const record: VersionRecord = { id, tree: tree as TreeId, parent: expected, summary, metadata: meta, createdAt };
        state.chain.push(record);
        state.byVersionId.set(id, record);
        return { kind: 'applied', version: { ...record } };
      },
      compareAndSwapSlot: async ({ slot, expectedRevision, nextPayload, retainTrees, guardLatestVersion }): Promise<SlotCasResult> => {
        const stage = 'compare_and_swap_slot';
        assertSlotName(slot, stage);
        if (!(nextPayload instanceof Uint8Array)) {
          throw failInput('invalid_input', 'nextPayload must be a Uint8Array', stage);
        }
        const retained = Array.from(new Set(retainTrees ?? []));
        for (const t of retained) requireTree(state, t, stage);

        if (guardLatestVersion !== undefined) {
          const currentHead = latestId(state);
          if (currentHead !== guardLatestVersion) {
            return { kind: 'mismatch', current: readSlotCopy(state, slot) };
          }
        }
        const currentSlot = readSlotCopy(state, slot);
        const currentRev = currentSlot?.revision ?? null;
        if (currentRev !== expectedRevision) {
          return { kind: 'mismatch', current: currentSlot };
        }

        state.seq += 1;
        const revision = sha256Hex(`slot:${state.seq}:${slot}:${Buffer.from(nextPayload).toString('base64')}`);
        state.slots.set(slot, {
          revision,
          payload: new Uint8Array(nextPayload),
          retainedTrees: retained,
        });
        return { kind: 'applied', revision };
      },
      maintain: async (maintainInput) => {
        assertPositiveLimit(maintainInput?.timeoutMs, 'timeoutMs', 'maintain');
        if (maintainInput?.signal?.aborted) return { kind: 'cancelled' };
        const before = await ro.stats();
        const after = await ro.stats();
        return { kind: 'completed', before, after };
      },
    };
  }

  async function openReadonlyVersionEngine(
    input: OpenReadonlyVersionEngineInput,
  ): Promise<ReadonlyVersionEngine> {
    const key = path.resolve(input.storeDir);
    const inspection = await inspectVersionStore({ storeDir: input.storeDir, fs: input.fs });
    if (inspection.kind !== 'ready') {
      throw new VersionEngineError(
        inspection.kind === 'absent' ? 'store_absent' : inspection.kind === 'incomplete' ? 'store_incomplete' : 'store_incompatible',
        `Version store is not ready: ${inspection.kind}`,
        { stage: 'open_readonly', outcome: 'not_applied' },
      );
    }
    const state = stores.get(key)!;
    if (input.onDiagnostic) {
      state.listeners.add(input.onDiagnostic);
      safeNotify(state, { stage: 'open_readonly', message: 'memory readonly store ready' });
    }
    return buildReadonly(state);
  }

  return {
    inspectVersionStore,
    openVersionEngine,
    openReadonlyVersionEngine,
    seedIncompleteStore: async (storeDir: string) => {
      const key = path.resolve(storeDir);
      fs.mkdirSync(key, { recursive: true });
      const state = newStoreState('initializing');
      stores.set(key, state);
    },
    emitTestDiagnostic: (storeDir: string, diagnostic: VersionEngineDiagnostic) => {
      const state = stores.get(path.resolve(storeDir));
      if (state) safeNotify(state, diagnostic);
    },
  };
}
