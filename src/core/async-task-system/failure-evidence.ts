/**
 * ATS-private recoverable failure snapshot (schema v2).
 *
 * Values are inspected through own/prototype property descriptors. Getters are
 * never invoked, arrays are never iterated with map/iterators, and unsupported
 * graphs are explicitly unsafe while the caller keeps the original reference.
 */
export interface CapturedFailureEvidence {
  readonly schema_version: 2;
  readonly root: FailureValue;
  readonly nodes: readonly FailureNode[];
}

export interface FailureCapture {
  readonly evidence: CapturedFailureEvidence;
  readonly unsafe: boolean;
  readonly diagnostics: readonly string[];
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
        const fields: Record<string, FailureValue> = {};
        for (const key of Object.getOwnPropertyNames(value)) {
          if (key === 'length' || /^\d+$/.test(key)) continue;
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
        diagnostics.push(`${path}:unsupported_object:${(value as { constructor?: { name?: string } }).constructor?.name ?? 'unknown'}`);
        nodes.push({ id, kind: 'unsupported', path, type: (value as { constructor?: { name?: string } }).constructor?.name ?? 'unknown' });
        return { kind: 'ref', id };
      }

      const fields: Record<string, FailureValue> = {};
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
        const standardStackGetter = Object.getOwnPropertyDescriptor(Error.prototype, 'stack')?.get;
        let nameIsAccessor = false;
        for (const key of ['name', 'message', 'stack', 'code', 'cause'] as const) {
          if (fields[key] !== undefined) continue;
          const descriptor = descriptorFor(value, key);
          if (descriptor === undefined) continue;
          if (descriptor.get !== undefined || descriptor.set !== undefined) {
            const getter = descriptor.get;
            if (key === 'name') nameIsAccessor = true;
            if (key === 'stack' && !nameIsAccessor && getter !== undefined
                && (getter === standardStackGetter
                  || /\[native code\]/.test(Function.prototype.toString.call(getter)))) {
              // The engine's standard stack getter is not user code; preserve it
              // without treating every ordinary Error as unsafe.
              try {
                fields[key] = visit(getter.call(value), `${path}.${key}`);
              } catch (stackError) {
                // silent: the standard stack read failed; the diagnostic retains it.
                diagnostics.push(`${path}.stack:standard_accessor_failed`);
                fields[key] = { kind: 'unsupported', path: `${path}.stack`, type: 'accessor' };
              }
              continue;
            }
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
      // silent: the original object reference is retained and the probe failure diagnosed.
      diagnostics.push(`${path}:probe_failed`);
      nodes.push({ id, kind: 'unsupported', path, type: 'probe_failed', diagnostic: String(cause) });
      return { kind: 'ref', id };
    }
  };

  const root = visit(error, '$');
  return {
    evidence: { schema_version: 2, root, nodes },
    unsafe: diagnostics.length > 0,
    diagnostics,
    original: error,
  };
}
