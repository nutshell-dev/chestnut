import type {
  InspectVersionStoreInput,
  OpenReadonlyVersionEngineInput,
  OpenVersionEngineInput,
  ReadonlyVersionEngine,
  SlotName,
  StoreInspection,
  VersionEngine,
  VersionId,
} from '../types.js';
import type { GitBackendContext } from './exec.js';
import { getStorageStats, maintainStorage } from './maintain.js';
import { inspectGitStore, openGitStore } from './store-layout.js';
import { compareAndSwapSlotRecord, readSlotRecord } from './slot.js';
import { captureTree, diffTrees, listTreeEntries, materializeTree, readTreeFiles } from './tree.js';
import {
  appendVersionRecord,
  getVersionRecord,
  listVersionRecords,
  readLatestVersion,
} from './version.js';

function buildReadonlyEngine(ctx: GitBackendContext): ReadonlyVersionEngine {
  return {
    emptyTree: ctx.emptyTree,
    materializeTree: input => materializeTree(ctx, input),
    listEntries: input => listTreeEntries(ctx, input),
    readFiles: input => readTreeFiles(ctx, input),
    diffTrees: input => diffTrees(ctx, input),
    readLatest: () => readLatestVersion(ctx),
    getVersion: (id: VersionId) => getVersionRecord(ctx, id),
    listVersions: input => listVersionRecords(ctx, input),
    readSlot: (slot: SlotName) => readSlotRecord(ctx, slot),
    stats: () => getStorageStats(ctx),
  };
}

export function inspectGitVersionStore(input: InspectVersionStoreInput): Promise<StoreInspection> {
  return inspectGitStore(input);
}

export async function openGitVersionEngine(input: OpenVersionEngineInput): Promise<VersionEngine> {
  const ctx = await openGitStore({
    storeDir: input.storeDir,
    fs: input.fs,
    mode: input.mode,
    onDiagnostic: input.onDiagnostic,
    stageLabel: 'open',
  });
  const readonlyPart = buildReadonlyEngine(ctx);
  return {
    ...readonlyPart,
    captureDirectory: input2 => captureTree(ctx, input2),
    appendVersion: input2 => appendVersionRecord(ctx, input2),
    compareAndSwapSlot: input2 => compareAndSwapSlotRecord(ctx, input2),
    maintain: input2 => maintainStorage(ctx, input2),
  };
}

export async function openReadonlyGitVersionEngine(
  input: OpenReadonlyVersionEngineInput,
): Promise<ReadonlyVersionEngine> {
  const ctx = await openGitStore({
    storeDir: input.storeDir,
    fs: input.fs,
    mode: 'existing',
    onDiagnostic: input.onDiagnostic,
    stageLabel: 'open_readonly',
  });
  return buildReadonlyEngine(ctx);
}
