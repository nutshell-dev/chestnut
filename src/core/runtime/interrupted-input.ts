/**
 * Phase 2476 Step H: validate and merge the frozen input projection of an
 * interrupted turn. This module is pure: Runtime owns all session I/O.
 */

import {
  findToolPairSafeInsertionIndex,
  type Message,
} from '../../foundation/dialog-store/index.js';

export const INTERRUPTED_INPUT_AUDIT_EVENTS = {
  SAVED: 'runtime_interrupted_inputs_saved',
} as const;

export interface InterruptedInputMerge {
  readonly messages: Message[];
  readonly savedIds: readonly string[];
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => canonicalize(item ?? null));
  const source = value as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(source).sort()) {
    if (source[key] !== undefined) result[key] = canonicalize(source[key]);
  }
  return result;
}

/** Block IDs are assigned by DialogStore and are not input identity/content. */
function businessContent(message: Message): Message['content'] {
  if (typeof message.content === 'string') return message.content;
  return message.content.map(block => {
    if (block === null || typeof block !== 'object') return block;
    const { blockId: _assignedBlockId, ...businessBlock } = block;
    return businessBlock;
  });
}

function businessIdentity(message: Message): string {
  return JSON.stringify(canonicalize({
    ...message,
    content: businessContent(message),
  }));
}

export function validateInterruptedInputs(inputs: readonly Message[]): void {
  const ids = new Set<string>();
  for (const input of inputs) {
    if (input.role !== 'user') {
      throw new Error(`Interrupted input ${String(input.inboxId ?? '<missing>')} must have role=user`);
    }
    if (typeof input.inboxId !== 'string' || input.inboxId.length === 0) {
      throw new Error('Interrupted input requires a non-empty inboxId');
    }
    if (ids.has(input.inboxId)) {
      throw new Error(`Duplicate interrupted input inboxId: ${input.inboxId}`);
    }
    ids.add(input.inboxId);
  }
}

function locateExisting(
  existing: readonly Message[],
  inputs: readonly Message[],
): ReadonlyMap<number, number> {
  const inputIndexById = new Map(inputs.map((input, index) => [input.inboxId!, index]));
  const matches = inputs.map(() => [] as number[]);
  existing.forEach((message, existingIndex) => {
    if (typeof message.inboxId !== 'string') return;
    const inputIndex = inputIndexById.get(message.inboxId);
    if (inputIndex !== undefined) matches[inputIndex].push(existingIndex);
  });

  const positions = new Map<number, number>();
  matches.forEach((indices, inputIndex) => {
    if (indices.length === 0) return;
    const id = inputs[inputIndex].inboxId!;
    if (indices.length !== 1) {
      throw new Error(`Interrupted input ${id} has ${indices.length} persisted messages`);
    }
    const persisted = existing[indices[0]];
    if (persisted.role !== 'user' || businessIdentity(persisted) !== businessIdentity(inputs[inputIndex])) {
      throw new Error(`Persisted interrupted input ${id} conflicts with its selected projection`);
    }
    positions.set(inputIndex, indices[0]);
  });

  let previous = -1;
  for (let inputIndex = 0; inputIndex < inputs.length; inputIndex++) {
    const position = positions.get(inputIndex);
    if (position === undefined) continue;
    if (position <= previous) {
      throw new Error(`Persisted interrupted inputs are out of order at ${inputs[inputIndex].inboxId}`);
    }
    previous = position;
  }
  return positions;
}

/** Verify identity, exact business content, uniqueness and target order after a read. */
export function assertInterruptedInputsPresent(
  existing: readonly Message[],
  inputs: readonly Message[],
): void {
  validateInterruptedInputs(inputs);
  const positions = locateExisting(existing, inputs);
  for (let index = 0; index < inputs.length; index++) {
    if (!positions.has(index)) {
      throw new Error(`Saved interrupted input ${inputs[index].inboxId} is missing on reread`);
    }
  }
}

interface MissingRun {
  readonly start: number;
  readonly end: number;
  readonly insertionIndex: number;
}

/**
 * Compute the only conservative merge shapes supported by the recovery contract:
 * an entirely absent batch may append; a persisted prefix may append only when it
 * is at the tail; interior/prefix gaps require an adjacent same-batch right anchor.
 * Anything else remains unacknowledged by the caller instead of guessing an order.
 */
export function planInterruptedInputMerge(
  existing: readonly Message[],
  inputs: readonly Message[],
): InterruptedInputMerge {
  validateInterruptedInputs(inputs);
  const positions = locateExisting(existing, inputs);
  const missing = inputs.filter((_, index) => !positions.has(index));
  if (missing.length === 0) return { messages: [...existing], savedIds: [] };

  const runs: MissingRun[] = [];
  if (positions.size === 0) {
    runs.push({ start: 0, end: inputs.length, insertionIndex: existing.length });
  } else {
    let inputIndex = 0;
    while (inputIndex < inputs.length) {
      if (positions.has(inputIndex)) {
        inputIndex++;
        continue;
      }
      const start = inputIndex;
      while (inputIndex < inputs.length && !positions.has(inputIndex)) inputIndex++;
      const end = inputIndex;
      const leftPosition = start > 0 ? positions.get(start - 1) : undefined;
      const rightPosition = end < inputs.length ? positions.get(end) : undefined;
      let insertionIndex: number;
      if (leftPosition !== undefined && rightPosition !== undefined) {
        if (rightPosition !== leftPosition + 1) {
          throw new Error(`Cannot locate interrupted input gap ${inputs[start].inboxId}: same-batch anchors are not adjacent`);
        }
        insertionIndex = rightPosition;
      } else if (rightPosition !== undefined) {
        insertionIndex = rightPosition;
      } else if (leftPosition !== undefined) {
        if (leftPosition !== existing.length - 1) {
          throw new Error(`Cannot append interrupted input suffix ${inputs[start].inboxId}: newer dialog progress exists`);
        }
        insertionIndex = existing.length;
      } else {
        throw new Error(`Cannot locate interrupted input ${inputs[start].inboxId}`);
      }
      runs.push({ start, end, insertionIndex });
    }
  }

  for (const run of runs) {
    if (findToolPairSafeInsertionIndex(existing, run.insertionIndex) !== run.insertionIndex) {
      throw new Error(`Cannot insert interrupted input ${inputs[run.start].inboxId} across a tool pair`);
    }
  }

  const messages = existing.map(message => structuredClone(message));
  for (const run of [...runs].sort((a, b) => b.insertionIndex - a.insertionIndex)) {
    messages.splice(
      run.insertionIndex,
      0,
      ...inputs.slice(run.start, run.end).map(input => structuredClone(input)),
    );
  }
  assertInterruptedInputsPresent(messages, inputs);
  return { messages, savedIds: missing.map(input => input.inboxId!) };
}
