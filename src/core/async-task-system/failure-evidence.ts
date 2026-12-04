/**
 * ATS-private recoverable failure snapshot (schema v2).
 *
 * Values are inspected through own/prototype property descriptors. Getters are
 * never invoked, arrays are never iterated with map/iterators, and unsupported
 * graphs are explicitly unsafe while the caller keeps the original reference.
 */
export interface CapturedFailureEvidence {
  readonly schema_version: 1 | 2;
  readonly root: FailureValue;
  readonly nodes: readonly FailureNode[];
}

export interface FailureCapture {
  readonly evidence: CapturedFailureEvidence;
  readonly unsafe: boolean;
  readonly diagnostics: readonly string[];
  readonly probeFailures: readonly { readonly path: string; readonly cause: unknown }[];
  readonly original: unknown;
}

export type FailureValue =
  | { readonly kind: 'primitive'; readonly value: string | number | boolean | null; readonly valueType?: string }
  | { readonly kind: 'ref'; readonly id: number }
  | { readonly kind: 'unsupported'; readonly path: string; readonly type: string };

interface FailureNode {
  readonly id: number;
  readonly kind: 'error' | 'aggregate' | 'object' | 'array' | 'unsupported';
  readonly path: string;
  readonly type: string;
  readonly fields?: Readonly<Record<string, FailureValue>>;
  readonly items?: readonly FailureValue[];
  readonly length?: number;
  readonly holes?: readonly number[];
  readonly symbolKeys?: readonly string[];
  readonly diagnostic?: string;
}

function primitive(value: unknown): FailureValue {
  if (value === null) return { kind: 'primitive', value: null };
  if (typeof value === 'string' || typeof value === 'boolean') return { kind: 'primitive', value };
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { kind: 'primitive', value: 'NaN', valueType: 'non_finite' };
    if (!Number.isFinite(value)) return { kind: 'primitive', value: String(value), valueType: 'non_finite' };
    if (Object.is(value, -0)) return { kind: 'primitive', value: '-0', valueType: 'negative_zero' };
    return { kind: 'primitive', value };
  }
  if (typeof value === 'bigint') return { kind: 'primitive', value: value.toString(), valueType: 'bigint' };
  if (value === undefined) return { kind: 'primitive', value: 'undefined', valueType: 'undefined' };
  throw new Error('not primitive');
}

function descriptorFor(value: object, key: string): PropertyDescriptor | undefined {
  let cursor: object | null = value;
  while (cursor !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(cursor, key);
    if (descriptor !== undefined) return descriptor;
    cursor = Object.getPrototypeOf(cursor) as object | null;
  }
  return undefined;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function captureFailureEvidence(error: unknown): FailureCapture {
  const nodes: FailureNode[] = [];
  const seen = new Map<object, number>();
  const diagnostics: string[] = [];
  const probeFailures: Array<{ readonly path: string; readonly cause: unknown }> = [];
  let nextId = 0;

  const visit = (value: unknown, path: string): FailureValue => {
    const simple = (() => { try { return primitive(value); } catch { return undefined; } })();
    if (simple !== undefined) return simple;
    if (typeof value === 'function' || typeof value === 'symbol') {
      diagnostics.push(`${path}:${typeof value}`);
      return { kind: 'unsupported', path, type: typeof value };
    }
    if (typeof value !== 'object' || value === null) {
      diagnostics.push(`${path}:unsupported_type`);
      return { kind: 'unsupported', path, type: typeof value };
    }
    const prior = seen.get(value);
    if (prior !== undefined) return { kind: 'ref', id: prior };
    const id = nextId;
    nextId += 1;
    seen.set(value, id);

    try {
      if (Array.isArray(value)) {
        const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
        const length = typeof lengthDescriptor?.value === 'number' ? lengthDescriptor.value : 0;
        const items: FailureValue[] = [];
        const holes: number[] = [];
        for (let index = 0; index < length; index += 1) {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
          if (descriptor === undefined) {
            holes.push(index);
            items.push({ kind: 'unsupported', path: `${path}[${index}]`, type: 'array_hole' });
          } else if (descriptor.get !== undefined || descriptor.set !== undefined) {
            diagnostics.push(`${path}[${index}]:accessor`);
            items.push({ kind: 'unsupported', path: `${path}[${index}]`, type: 'accessor' });
          } else {
            items.push(visit(descriptor.value, `${path}[${index}]`));
          }
        }
        const fields: Record<string, FailureValue> = Object.create(null) as Record<string, FailureValue>;
        for (const key of Object.getOwnPropertyNames(value)) {
          if (key === 'length') continue;
          const numeric = Number(key);
          const canonicalIndex = Number.isInteger(numeric) && numeric >= 0 && numeric < 4_294_967_295
            && String(numeric) === key;
          if (canonicalIndex) continue;
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (descriptor === undefined) continue;
          if (descriptor.get !== undefined || descriptor.set !== undefined) {
            diagnostics.push(`${path}.${key}:accessor`);
            fields[key] = { kind: 'unsupported', path: `${path}.${key}`, type: 'accessor' };
          } else {
            fields[key] = visit(descriptor.value, `${path}.${key}`);
          }
        }
        const symbolKeys = Object.getOwnPropertySymbols(value).map(symbol => String(symbol));
        if (symbolKeys.length > 0) diagnostics.push(`${path}:symbol_keys`);
        nodes.push({
          id, kind: 'array', path, type: 'array', length, items, holes,
          ...(Object.keys(fields).length > 0 ? { fields } : {}),
          ...(symbolKeys.length > 0 ? { symbolKeys } : {}),
        });
        return { kind: 'ref', id };
      }

      const isError = value instanceof Error;
      const isAggregate = typeof AggregateError !== 'undefined' && value instanceof AggregateError;
      if (!isError && !isPlainObject(value)) {
        diagnostics.push(`${path}:unsupported_object`);
        nodes.push({ id, kind: 'unsupported', path, type: 'unsupported_object' });
        return { kind: 'ref', id };
      }

      const fields: Record<string, FailureValue> = Object.create(null) as Record<string, FailureValue>;
      let diagnostic: string | undefined;
      for (const key of Object.getOwnPropertyNames(value)) {
        // Standard Error.stack is handled below with the engine getter only.
        if (isError && key === 'stack') continue;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor === undefined) continue;
        if (descriptor.get !== undefined || descriptor.set !== undefined) {
          diagnostics.push(`${path}.${key}:accessor`);
          fields[key] = { kind: 'unsupported', path: `${path}.${key}`, type: 'accessor' };
          continue;
        }
        fields[key] = visit(descriptor.value, `${path}.${key}`);
      }
      if (isError) {
        for (const key of ['name', 'message', 'stack', 'code', 'cause'] as const) {
          if (fields[key] !== undefined) continue;
          const descriptor = descriptorFor(value, key);
          if (descriptor === undefined) continue;
          if (descriptor.get !== undefined || descriptor.set !== undefined) {
            diagnostics.push(`${path}.${key}:inherited_accessor`);
            fields[key] = { kind: 'unsupported', path: `${path}.${key}`, type: 'accessor' };
          } else {
            fields[key] = visit(descriptor.value, `${path}.${key}`);
          }
        }
      }
      if (isAggregate) {
        const descriptor = descriptorFor(value, 'errors');
        if (descriptor?.get !== undefined || descriptor?.set !== undefined) {
          diagnostics.push(`${path}.errors:accessor`);
          fields.errors = { kind: 'unsupported', path: `${path}.errors`, type: 'accessor' };
        } else if (descriptor?.value !== undefined) {
          fields.errors = visit(descriptor.value, `${path}.errors`);
        }
      }
      const symbolKeys = Object.getOwnPropertySymbols(value).map(symbol => String(symbol));
      if (symbolKeys.length > 0) diagnostics.push(`${path}:symbol_keys`);
      nodes.push({
        id,
        kind: isAggregate ? 'aggregate' : isError ? 'error' : 'object',
        path,
        type: isAggregate ? 'AggregateError' : isError ? 'Error' : 'object',
        fields,
        ...(diagnostic !== undefined ? { diagnostic } : {}),
        ...(symbolKeys.length > 0 ? { symbolKeys } : {}),
      });
      return { kind: 'ref', id };
    } catch (cause) {
      // silent: the original probe cause is retained without invoking toString.
      diagnostics.push(`${path}:probe_failed`);
      probeFailures.push({ path, cause });
      nodes.push({ id, kind: 'unsupported', path, type: 'probe_failed', diagnostic: 'probe_failed' });
      return { kind: 'ref', id };
    }
  };

  const root = visit(error, '$');
  const evidence = deepFreezeEvidence({ schema_version: 2 as const, root, nodes });
  return {
    evidence,
    unsafe: diagnostics.length > 0 || probeFailures.length > 0,
    diagnostics,
    probeFailures,
    original: error,
  };
}

function deepFreezeEvidence(evidence: CapturedFailureEvidence): CapturedFailureEvidence {
  for (const node of evidence.nodes) {
    if (node.fields !== undefined) {
      for (const value of Object.values(node.fields)) Object.freeze(value);
      Object.freeze(node.fields);
    }
    if (node.items !== undefined) Object.freeze(node.items);
    Object.freeze(node);
  }
  Object.freeze(evidence.nodes);
  Object.freeze(evidence.root);
  return Object.freeze(evidence);
}

export type FailureEvidenceRead =
  | { readonly kind: 'ok'; readonly evidence: CapturedFailureEvidence }
  | { readonly kind: 'unknown'; readonly reason: string };

/** Validate historical v1/v2 evidence for display/recovery; never reconstruct classes/functions. */
export function readFailureEvidence(value: unknown): FailureEvidenceRead {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'unknown', reason: 'failure evidence is not an object' };
  }
  const record = value as Record<string, unknown>;
  if (record.schema_version !== 1 && record.schema_version !== 2) {
    return { kind: 'unknown', reason: 'unsupported failure evidence version' };
  }
  if (!Array.isArray(record.nodes)) return { kind: 'unknown', reason: 'failure evidence nodes missing' };
  const nodes: FailureNode[] = [];
  const ids = new Set<number>();
  for (const candidate of record.nodes) {
    if (candidate === null || typeof candidate !== 'object') return { kind: 'unknown', reason: 'failure node is not an object' };
    const node = candidate as FailureNode;
    if (!Number.isSafeInteger(node.id) || node.id < 0 || ids.has(node.id)) {
      return { kind: 'unknown', reason: 'failure node id invalid or duplicate' };
    }
    ids.add(node.id);
    nodes.push(node);
  }
  const root = record.root as FailureValue | undefined;
  if (root === undefined || (root.kind === 'ref' && !ids.has(root.id))) {
    return { kind: 'unknown', reason: 'failure root ref missing' };
  }
  return {
    kind: 'ok',
    evidence: deepFreezeEvidence({ schema_version: record.schema_version as 1 | 2, root, nodes }),
  };
}

/** Safe display projection; consumes only validated graph data, never the raw object. */
export function projectFailureEvidence(evidence: CapturedFailureEvidence, fallback: string): string {
  const byId = new Map(evidence.nodes.map(node => [node.id, node]));
  const readField = (nodeId: number | undefined, key: string): string | undefined => {
    if (nodeId === undefined) return undefined;
    const value = byId.get(nodeId)?.fields?.[key];
    if (value?.kind === 'primitive') return String(value.value);
    return undefined;
  };
  const rootId = evidence.root.kind === 'ref' ? evidence.root.id : undefined;
  const name = readField(rootId, 'name');
  const message = readField(rootId, 'message');
  const code = readField(rootId, 'code');
  if (message === undefined && name === undefined && code === undefined) return fallback;
  return [name ?? 'Error', message ?? fallback, ...(code !== undefined ? [`code=${code}`] : [])].join(': ');
}
