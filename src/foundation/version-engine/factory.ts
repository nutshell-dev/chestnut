import { VersionEngineError } from './errors.js';
import type {
  InspectVersionStoreInput,
  OpenReadonlyVersionEngineInput,
  OpenVersionEngineInput,
  ReadonlyVersionEngine,
  StoreInspection,
  VersionEngine,
} from './types.js';

export async function inspectVersionStore(
  _input: InspectVersionStoreInput,
): Promise<StoreInspection> {
  throw new VersionEngineError('engine_failure', 'VersionEngine backend is not yet wired', {
    stage: 'inspect',
    outcome: 'not_applied',
  });
}

export async function openVersionEngine(
  _input: OpenVersionEngineInput,
): Promise<VersionEngine> {
  throw new VersionEngineError('engine_failure', 'VersionEngine backend is not yet wired', {
    stage: 'open',
    outcome: 'not_applied',
  });
}

export async function openReadonlyVersionEngine(
  _input: OpenReadonlyVersionEngineInput,
): Promise<ReadonlyVersionEngine> {
  throw new VersionEngineError('engine_failure', 'VersionEngine backend is not yet wired', {
    stage: 'open_readonly',
    outcome: 'not_applied',
  });
}
