/**
 * ATS-private recoverable failure snapshot.
 *
 * This is not a NodeUtils capability. It preserves the error graph without
 * invoking getters: unsupported values/accessors are diagnosed and reported as
 * unsafe while the caller keeps the original value in memory.
 */
import { formatErr } from '../../foundation/node-utils/index.js';

export interface CapturedFailureEvidence {
  readonly schema_version: 1;
  readonly root: FailureValue;
  readonly nodes: readonly FailureNode[];
}

export interface FailureCapture {
  readonly evidence: CapturedFailureEvidence;
  readonly unsafe: boolean;
  readonly diagnostics: readonly string[];
  readonly original: unknown;
}

type FailureValue =
  | { readonly kind: 'primitive'; readonly value: string | number | boolean | null }
  | { readonly kind: 'ref'; readonly id: number }
  | { readonly kind: 'unsupported'; readonly path: string; readonly type: string };

interface FailureNode {
  readonly id: number;
  readonly kind: 'error' | 'aggregate' | 'object' | 'array' | 'unsupported';
  readonly path: string;
  readonly type: string;
  readonly fields?: Readonly<Record<string, FailureValue>>;
  readonly items?: readonly FailureValue[];
  readonly refs?: readonly FailureValue[];
  readonly diagnostic?: string;
}

function primitive(value: unknown): FailureValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { kind: 'primitive', value: value as string | boolean | null };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { kind: 'unsupported', path: '', type: 'non_finite_number' };
    return { kind: 'primitive', value };
  }
  if (typeof value === 'bigint') return { kind: 'primitive', value: value.toString() };
  if (value === undefined) return { kind: 'primitive', value: 'undefined' };
  return undefined;
}

export function captureFailureEvidence(error: unknown): FailureCapture {
  const nodes: FailureNode[] = [];
  const seen = new Map<object, number>();
  const diagnostics: string[] = [];
  let nextId = 0;

  const visit = (value: unknown, path: string): FailureValue => {
    const simple = primitive(value);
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

    if (Array.isArray(value)) {
      const items = value.map((entry, index) => visit(entry, `${path}[${index}]`));
      nodes.push({ id, kind: 'array', path, type: 'array', items });
      return { kind: 'ref', id };
    }

    const isError = value instanceof Error;
    const fields: Record<string, FailureValue> = {};
    let kind: FailureNode['kind'] = isError ? 'error' : 'object';
    let diagnostic: string | undefined;
    try {
      for (const key of Object.getOwnPropertyNames(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (descriptor === undefined) continue;
        if (descriptor.get !== undefined || descriptor.set !== undefined) {
          diagnostics.push(`${path}.${key}:accessor`);
          fields[key] = { kind: 'unsupported', path: `${path}.${key}`, type: 'accessor' };
          continue;
        }
        fields[key] = visit(descriptor.value, `${path}.${key}`);
      }
    } catch (cause) {
      // silent: the diagnostic retains the cause as evidence, not a throw.
      diagnostic = `own-property-read-failed:${formatErr(cause)}`;
      diagnostics.push(diagnostic);
    }

    if (value instanceof AggregateError) {
      kind = 'aggregate';
      fields.errors = visit(value.errors, `${path}.errors`);
    }
    if (isError) {
      // name/stack commonly live on Error.prototype; these are standard data
      // properties, not user accessors. message is usually own but the fallback
      // also covers subclasses that only expose the inherited value.
      for (const key of ['name', 'message', 'stack'] as const) {
        if (fields[key] === undefined) {
          const standard = (value as Error)[key];
          if (typeof standard === 'string') fields[key] = visit(standard, `${path}.${key}`);
        }
      }
      for (const key of ['code', 'cause'] as const) {
        if (fields[key] === undefined) {
          const descriptor = Object.getOwnPropertyDescriptor(value, key);
          if (descriptor?.value !== undefined) fields[key] = visit(descriptor.value, `${path}.${key}`);
        }
      }
    }
    nodes.push({
      id, kind, path, type: isError ? value.name : 'object', fields,
      ...(diagnostic !== undefined ? { diagnostic } : {}),
    });
    return { kind: 'ref', id };
  };

  const root = visit(error, '$');
  return {
    evidence: { schema_version: 1, root, nodes },
    unsafe: diagnostics.length > 0,
    diagnostics,
    original: error,
  };
}
