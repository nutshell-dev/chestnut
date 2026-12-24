import type {
  InspectVersionStoreInput,
  OpenReadonlyVersionEngineInput,
  OpenVersionEngineInput,
  ReadonlyVersionEngine,
  StoreInspection,
  VersionEngine,
} from './types.js';
import {
  inspectGitVersionStore,
  openGitVersionEngine,
  openReadonlyGitVersionEngine,
} from './git-backend/index.js';

export function inspectVersionStore(input: InspectVersionStoreInput): Promise<StoreInspection> {
  return inspectGitVersionStore(input);
}

export function openVersionEngine(input: OpenVersionEngineInput): Promise<VersionEngine> {
  return openGitVersionEngine(input);
}

export function openReadonlyVersionEngine(
  input: OpenReadonlyVersionEngineInput,
): Promise<ReadonlyVersionEngine> {
  return openReadonlyGitVersionEngine(input);
}
