/** VersionStore test-only operation facts, backed by the injected L1 provider. */
import {
  operationSlot,
  readOperation,
  VersionOperationJournal,
} from '../../../src/foundation/version-store/operation-journal.js';
import type {
  OperationHead,
  OperationRecord,
} from '../../../src/foundation/version-store/operation-records.js';
import type { VersionEngine } from '../../../src/foundation/version-engine/index.js';
import type { RepositoryLayout } from './suite/helpers/repository-fixture.js';

export interface DeterministicGate {
  entered: Promise<void>;
  released: Promise<void>;
  arrive: () => void;
  release: () => void;
}

export function deterministicGate(): DeterministicGate {
  let arrive!: () => void;
  let release!: () => void;
  return {
    entered: new Promise<void>(resolve => { arrive = resolve; }),
    released: new Promise<void>(resolve => { release = resolve; }),
    arrive: () => arrive(),
    release: () => release(),
  };
}

export function makeOperationEngine(layout: RepositoryLayout): Promise<VersionEngine> {
  return layout.engineProvider.openVersionEngine({
    storeDir: layout.storeDir,
    fs: layout.fsFactory(layout.ownerRoot),
    mode: 'existing',
  });
}

export async function readOperationFact(
  layout: RepositoryLayout,
  operationId: string,
): Promise<OperationHead> {
  const head = await readOperation(await makeOperationEngine(layout), operationId);
  if (head === null) throw new Error(`Missing operation fact: ${operationId}`);
  return head;
}

export async function replaceOperationFact(
  layout: RepositoryLayout,
  expected: OperationHead,
  record: OperationRecord,
): Promise<OperationHead> {
  const engine = await makeOperationEngine(layout);
  const result = await new VersionOperationJournal(engine).write(
    operationSlot(record.operationId),
    record,
    expected.revision,
  );
  if (result.kind !== 'applied') throw new Error('Operation fixture was concurrently advanced');
  return { revision: result.revision, record };
}

/** Write malformed or wrong-binding payloads without repairing them through production. */
export async function replaceOperationPayload(
  layout: RepositoryLayout,
  operationId: string,
  expectedRevision: string,
  payload: Uint8Array,
): Promise<string> {
  const engine = await makeOperationEngine(layout);
  const result = await engine.compareAndSwapSlot({
    slot: operationSlot(operationId),
    expectedRevision,
    nextPayload: payload,
  });
  if (result.kind !== 'applied') throw new Error('Operation payload fixture was concurrently advanced');
  return result.revision;
}
