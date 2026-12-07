/**
 * Private tagged-json-v2 encoder for response evidence.
 *
 * Only data descriptors are read from input objects. The returned JSON contains
 * data only: dynamic dictionaries have null prototypes and functions are tags,
 * so an input toJSON/getter/iterator can never run while encoding or printing.
 */

export type EvidenceContentPolicy = 'diagnostic' | 'response';

export interface EncodingOptions {
  policy: EvidenceContentPolicy;
  secret: string | undefined;
}

interface RedactionReport {
  policy: string;
  key_paths: string[];
  key_count: number;
  secret_paths: string[];
  secret_count: number;
  total_count: number;
}

interface EncodeContext {
  policy: EvidenceContentPolicy;
  secrets: readonly string[];
  redactions: RedactionReport;
  completeness: 'complete' | 'partial';
  seen: Map<object, string>;
  describing: Set<object>;
}

type Dictionary = Record<string, unknown>;
type OwnKey = string | symbol;

type DescriptorResult =
  | { ok: true; descriptor: PropertyDescriptor | undefined }
  | { ok: false; error: unknown };

const ENCODING = 'tagged-json-v2';
const DIAGNOSTIC_POLICY = 'diagnostic-credential-exclusion-v2';
const RESPONSE_POLICY = 'response-verbatim-v1';
const CREDENTIAL_KEY_MARKER = `[credential-excluded:${DIAGNOSTIC_POLICY}]`;

const CREDENTIAL_KEYS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'apikey',
  'accesstoken',
  'refreshtoken',
]);

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object;
const uint8BufferGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')!.get!;
const uint8OffsetGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteOffset')!.get!;
const uint8LengthGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')!.get!;
const arrayBufferLengthGetter = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;
const arrayBufferSlice = ArrayBuffer.prototype.slice;
// Capture V8's trusted lazy-stack accessor once. Never infer native code from
// Function#toString: a Proxy around a function produces the same source text.
const nativeErrorStackGetter = Object.getOwnPropertyDescriptor(new Error(''), 'stack')?.get;

function dictionary(): Dictionary {
  return Object.create(null) as Dictionary;
}

function pointerChild(pointer: string, key: string | number): string {
  const segment = String(key).replace(/~/g, '~0').replace(/\//g, '~1');
  return `${pointer}/${segment}`;
}

function accessorFact(descriptor: PropertyDescriptor, inherited = false): Dictionary {
  const fact = dictionary();
  fact.$type = 'accessor-not-evaluated';
  fact.enumerable = Boolean(descriptor.enumerable);
  fact.hasGetter = typeof descriptor.get === 'function';
  fact.hasSetter = typeof descriptor.set === 'function';
  if (inherited) fact.inherited = true;
  return fact;
}

function unavailable(reason: string): Dictionary {
  return { $type: 'unavailable', reason };
}

function inspectionFailure(stage: string, value: unknown, reason = 'error_description_failed'): Dictionary {
  return {
    $type: 'inspection-failure',
    stage,
    valueType: typeof value,
    reason,
  };
}

function markPartial(context: EncodeContext): void {
  context.completeness = 'partial';
}

function isCredentialKey(key: string): boolean {
  return CREDENTIAL_KEYS.has(key.toLowerCase());
}

function redactString(value: string, pointer: string, context: EncodeContext): string {
  if (context.policy === 'response') return value;
  let result = value;
  for (const secret of context.secrets) {
    if (!secret) continue;
    let count = 0;
    let offset = result.indexOf(secret);
    while (offset !== -1) {
      count += 1;
      offset = result.indexOf(secret, offset + secret.length);
    }
    if (count === 0) continue;
    result = result.split(secret).join(CREDENTIAL_KEY_MARKER);
    context.redactions.secret_paths.push(pointer);
    context.redactions.secret_count += count;
  }
  return result;
}

function redactCredentialKey(pointer: string, context: EncodeContext): string {
  context.redactions.key_paths.push(pointer);
  context.redactions.key_count += 1;
  return CREDENTIAL_KEY_MARKER;
}

function descriptorOf(value: object, key: OwnKey): DescriptorResult {
  try {
    return { ok: true, descriptor: Object.getOwnPropertyDescriptor(value, key) };
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    return { ok: false, error };
  }
}

function describeFailure(error: unknown, pointer: string, context: EncodeContext, stage: string): unknown {
  if ((typeof error !== 'object' || error === null) && typeof error !== 'function') {
    return encodeValue(error, pointer, context);
  }
  const object = error as object;
  if (context.describing.has(object)) return inspectionFailure(stage, error);
  context.describing.add(object);
  try {
    return encodeValue(error, pointer, context);
  } catch {
    // silent: the caller receives an explicit non-throwing inspection failure.
    return inspectionFailure(stage, error);
  } finally {
    context.describing.delete(object);
  }
}

function serializationFailure(
  stage: string,
  error: unknown,
  pointer: string,
  context: EncodeContext,
): Dictionary {
  markPartial(context);
  const failure = dictionary();
  failure.$type = 'serialization_failure';
  failure.stage = stage;
  failure.error = describeFailure(error, pointerChild(pointer, 'error'), context, stage);
  return failure;
}

function propertyFailure(
  stage: string,
  error: unknown,
  pointer: string,
  context: EncodeContext,
  owner?: object,
): Dictionary {
  markPartial(context);
  const failure = dictionary();
  failure.$type = 'property-inspection-failure';
  failure.stage = stage;
  failure.error = owner && context.describing.has(owner)
    ? inspectionFailure(stage, error)
    : describeFailure(error, pointerChild(pointer, 'error'), context, stage);
  return failure;
}

function ownKeysFailure(
  value: object,
  error: unknown,
  pointer: string,
  context: EncodeContext,
): Dictionary {
  if (context.describing.has(value)) {
    markPartial(context);
    return inspectionFailure('ownKeys', error);
  }
  return serializationFailure('ownKeys', error, pointer, context);
}

function symbolFact(key: symbol, pointer: string, context: EncodeContext): Dictionary {
  return {
    type: 'symbol',
    description: redactString(key.description ?? '', pointerChild(pointer, 'description'), context),
  };
}

function encodePrimitive(value: unknown, pointer: string, context: EncodeContext): unknown {
  if (value === undefined) return { $type: 'undefined' };
  if (value === null) return null;
  switch (typeof value) {
    case 'string': return redactString(value, pointer, context);
    case 'boolean': return value;
    case 'number':
      if (Number.isFinite(value)) return value;
      return { $type: 'number', value: Number.isNaN(value) ? 'NaN' : value > 0 ? 'Infinity' : '-Infinity' };
    case 'bigint': return { $type: 'bigint', value: value.toString() };
    case 'symbol': return { $type: 'symbol', description: redactString(value.description ?? '', pointerChild(pointer, 'description'), context) };
    default: return undefined;
  }
}

function encodeValue(value: unknown, pointer: string, context: EncodeContext): unknown {
  const primitive = encodePrimitive(value, pointer, context);
  if (primitive !== undefined || value === undefined || value === null) return primitive;
  if (typeof value === 'function') return encodeFunction(value, pointer, context);
  if (typeof value !== 'object') return unavailable('unsupported_primitive');

  try {
    const object = value as object;
    const existing = context.seen.get(object);
    if (existing !== undefined) return { $type: 'ref', pointer: existing };

    if (value instanceof Error) {
      context.seen.set(object, pointer);
      return encodeError(value, pointer, context);
    }
    if (Array.isArray(value)) {
      context.seen.set(object, pointer);
      return encodeArray(value, pointer, context);
    }
    if (value instanceof Uint8Array) return encodeUint8Array(value, pointer, context);
    if (value instanceof ArrayBuffer) return encodeArrayBuffer(value, pointer, context);
    if (value instanceof Date) return encodeDate(value);
    if (value instanceof Map) {
      context.seen.set(object, pointer);
      return encodeMap(value, pointer, context);
    }
    if (value instanceof Set) {
      context.seen.set(object, pointer);
      return encodeSet(value, pointer, context);
    }

    context.seen.set(object, pointer);
    return encodeObject(object, pointer, context);
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    return serializationFailure('encode', error, pointer, context);
  }
}

function encodeFunction(value: Function, pointer: string, context: EncodeContext): Dictionary {
  const encoded = dictionary();
  encoded.$type = 'function';
  encoded.reason = 'not_reconstructable';
  const result = descriptorOf(value, 'name');
  if (!result.ok) {
    encoded.name = propertyFailure('getOwnPropertyDescriptor', result.error, pointerChild(pointer, 'name'), context, value);
  } else if (!result.descriptor) {
    encoded.name = '(anonymous)';
  } else if ('value' in result.descriptor) {
    encoded.name = typeof result.descriptor.value === 'string'
      ? redactString(result.descriptor.value, pointerChild(pointer, 'name'), context)
      : '(anonymous)';
  } else {
    encoded.name = accessorFact(result.descriptor);
  }
  return encoded;
}

function encodeObject(value: object, pointer: string, context: EncodeContext): Dictionary {
  const encoded = dictionary();
  let keys: OwnKey[];
  try {
    keys = Reflect.ownKeys(value);
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    return ownKeysFailure(value, error, pointer, context);
  }

  const symbols: Dictionary[] = [];
  let symbolMetadataKey = 'symbols';
  while (keys.includes(symbolMetadataKey)) symbolMetadataKey = `$${symbolMetadataKey}`;
  for (const key of keys) {
    const symbolValuePointer = () => pointerChild(pointerChild(pointerChild(pointer, symbolMetadataKey), symbols.length), 'value');
    const keyPointer = typeof key === 'symbol' ? symbolValuePointer() : pointerChild(pointer, key);
    const result = descriptorOf(value, key);
    if (!result.ok) {
      if (typeof key === 'symbol') {
        symbols.push({ key: symbolFact(key, pointerChild(pointerChild(pointerChild(pointer, symbolMetadataKey), symbols.length), 'key'), context), value: propertyFailure('getOwnPropertyDescriptor', result.error, keyPointer, context, value) });
      } else {
        encoded[key] = propertyFailure('getOwnPropertyDescriptor', result.error, keyPointer, context, value);
      }
      continue;
    }
    const descriptor = result.descriptor;
    if (!descriptor) {
      const failure = propertyFailure('getOwnPropertyDescriptor', new Error('descriptor unavailable'), keyPointer, context, value);
      if (typeof key === 'symbol') symbols.push({ key: symbolFact(key, pointerChild(pointerChild(pointerChild(pointer, symbolMetadataKey), symbols.length), 'key'), context), value: failure });
      else encoded[key] = failure;
      continue;
    }
    if (typeof key === 'symbol') {
      symbols.push(encodeSymbolEntry(key, descriptor, symbols.length, pointer, context, symbolMetadataKey));
      continue;
    }
    const fieldPointer = pointerChild(pointer, key);
    if (context.policy === 'diagnostic' && isCredentialKey(key)) {
      encoded[key] = redactCredentialKey(fieldPointer, context);
      continue;
    }
    if (!('value' in descriptor)) {
      encoded[key] = accessorFact(descriptor);
      continue;
    }
    if (!descriptor.enumerable) continue;
    encoded[key] = encodeValue(descriptor.value, fieldPointer, context);
  }
  if (symbols.length > 0) encoded[symbolMetadataKey] = symbols;
  return encoded;
}

function encodeSymbolEntry(
  key: symbol,
  descriptor: PropertyDescriptor,
  index: number,
  pointer: string,
  context: EncodeContext,
  metadataKey = 'symbols',
): Dictionary {
  const entry = dictionary();
  entry.key = symbolFact(key, pointerChild(pointerChild(pointerChild(pointer, metadataKey), index), 'key'), context);
  entry.enumerable = Boolean(descriptor.enumerable);
  const valuePointer = pointerChild(pointerChild(pointerChild(pointer, metadataKey), index), 'value');
  entry.value = 'value' in descriptor
    ? encodeValue(descriptor.value, valuePointer, context)
    : accessorFact(descriptor);
  return entry;
}

interface ErrorCoreProperty {
  descriptor?: PropertyDescriptor;
  inherited: boolean;
  failed?: unknown;
  missing: boolean;
}

function errorCoreProperty(value: Error, key: string): ErrorCoreProperty {
  const own = descriptorOf(value, key);
  if (!own.ok) return { inherited: false, failed: own.error, missing: false };
  if (own.descriptor) return { descriptor: own.descriptor, inherited: false, missing: false };
  try {
    let prototype = Object.getPrototypeOf(value) as object | null;
    while (prototype) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
      if (descriptor) return { descriptor, inherited: true, missing: false };
      prototype = Object.getPrototypeOf(prototype) as object | null;
    }
    return { inherited: true, missing: true };
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    return { inherited: true, failed: error, missing: false };
  }
}

function encodeError(value: Error, pointer: string, context: EncodeContext): Dictionary {
  const encoded = dictionary();
  encoded.$type = 'error';
  let stackWouldEvaluateAccessor = false;

  for (const key of ['name', 'message'] as const) {
    const property = errorCoreProperty(value, key);
    const fieldPointer = pointerChild(pointer, key);
    if ('failed' in property) {
      encoded[key] = propertyFailure('getOwnPropertyDescriptor', property.failed, fieldPointer, context, value);
      stackWouldEvaluateAccessor = true;
    } else if (property.missing || !property.descriptor) {
      encoded[key] = unavailable('property_not_found');
    } else if (!('value' in property.descriptor)) {
      encoded[key] = accessorFact(property.descriptor, property.inherited);
      stackWouldEvaluateAccessor = true;
    } else {
      encoded[key] = encodeValue(property.descriptor.value, fieldPointer, context);
    }
  }

  const stackPointer = pointerChild(pointer, 'stack');
  if (stackWouldEvaluateAccessor) {
    encoded.stack = unavailable('stack_would_evaluate_accessor');
    markPartial(context);
  } else {
    const stack = errorCoreProperty(value, 'stack');
    if ('failed' in stack) {
      encoded.stack = propertyFailure('getOwnPropertyDescriptor', stack.failed, stackPointer, context, value);
    } else if (stack.descriptor) {
      if ('value' in stack.descriptor) {
        encoded.stack = encodeValue(stack.descriptor.value, stackPointer, context);
      } else if (!stack.inherited && stack.descriptor.get === nativeErrorStackGetter) {
        // Evaluate only the exact trusted V8 accessor captured at module load,
        // after name/message were proved not to be accessors. User getters and
        // Proxy-wrapped functions always take the non-evaluating branch.
        try {
          encoded.stack = encodeValue(Reflect.apply(stack.descriptor.get!, value, []), stackPointer, context);
        } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
          encoded.stack = propertyFailure('stack_evaluation', error, stackPointer, context, value);
        }
      } else {
        encoded.stack = accessorFact(stack.descriptor, stack.inherited);
      }
    }
  }

  const cause = errorCoreProperty(value, 'cause');
  const causePointer = pointerChild(pointer, 'cause');
  if ('failed' in cause) {
    encoded.cause = propertyFailure('getOwnPropertyDescriptor', cause.failed, causePointer, context, value);
  } else if (cause.descriptor) {
    encoded.cause = 'value' in cause.descriptor
      ? encodeValue(cause.descriptor.value, causePointer, context)
      : accessorFact(cause.descriptor, cause.inherited);
  }

  const fields = dictionary();
  let fieldCount = 0;
  let symbols: Dictionary[] = [];
  let keys: OwnKey[];
  try {
    keys = Reflect.ownKeys(value);
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    fields.$inspection = ownKeysFailure(value, error, pointerChild(pointerChild(pointer, 'fields'), '$inspection'), context);
    encoded.fields = fields;
    return encoded;
  }

  for (const key of keys) {
    if (typeof key === 'string' && (key === 'name' || key === 'message' || key === 'stack' || key === 'cause')) continue;
    const isSymbol = typeof key === 'symbol';
    const index = isSymbol ? symbols.length : 0;
    const fieldPointer = isSymbol
      ? pointerChild(pointerChild(pointerChild(pointer, 'symbols'), index), 'value')
      : pointerChild(pointerChild(pointer, 'fields'), key);
    const result = descriptorOf(value, key);
    if (!result.ok) {
      const failure = propertyFailure('getOwnPropertyDescriptor', result.error, fieldPointer, context, value);
      if (isSymbol) symbols.push({ key: symbolFact(key, pointerChild(pointerChild(pointerChild(pointer, 'symbols'), index), 'key'), context), value: failure });
      else fields[key] = failure;
      if (!isSymbol) fieldCount += 1;
      continue;
    }
    const descriptor = result.descriptor;
    if (!descriptor) {
      const failure = propertyFailure('getOwnPropertyDescriptor', new Error('descriptor unavailable'), fieldPointer, context, value);
      if (isSymbol) symbols.push({ key: symbolFact(key, pointerChild(pointerChild(pointerChild(pointer, 'symbols'), index), 'key'), context), value: failure });
      else fields[key] = failure;
      if (!isSymbol) fieldCount += 1;
      continue;
    }
    if (isSymbol) {
      symbols.push(encodeSymbolEntry(key, descriptor, symbols.length, pointer, context));
      continue;
    }
    fieldCount += 1;
    if (context.policy === 'diagnostic' && isCredentialKey(key)) {
      fields[key] = redactCredentialKey(fieldPointer, context);
    } else {
      fields[key] = 'value' in descriptor
        ? encodeValue(descriptor.value, fieldPointer, context)
        : accessorFact(descriptor);
    }
  }
  if (fieldCount > 0) encoded.fields = fields;
  if (symbols.length > 0) encoded.symbols = symbols;
  return encoded;
}

interface ArrayProperty {
  key: OwnKey;
  descriptor?: PropertyDescriptor;
  failed: boolean;
  failure?: unknown;
  missingDescriptor: boolean;
}

function canonicalArrayIndex(key: string): number | undefined {
  if (key === '') return undefined;
  const index = Number(key);
  if (!Number.isInteger(index) || index < 0 || index >= 0xffff_ffff || String(index) !== key) return undefined;
  return index;
}

function encodeArray(value: unknown[], pointer: string, context: EncodeContext): Dictionary | unknown[] {
  let keys: OwnKey[];
  try {
    keys = Reflect.ownKeys(value);
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    return ownKeysFailure(value, error, pointer, context);
  }

  const properties = new Map<OwnKey, ArrayProperty>();
  for (const key of keys) {
    const result = descriptorOf(value, key);
    properties.set(key, {
      key,
      descriptor: result.ok ? result.descriptor : undefined,
      failed: !result.ok,
      failure: result.ok ? undefined : result.error,
      missingDescriptor: result.ok && !result.descriptor,
    });
  }

  const lengthProperty = properties.get('length');
  const hasLength = lengthProperty?.descriptor !== undefined
    && 'value' in lengthProperty.descriptor
    && typeof lengthProperty.descriptor.value === 'number'
    && !lengthProperty.failed
    && !lengthProperty.missingDescriptor;
  const length = hasLength ? (lengthProperty!.descriptor as { value: number }).value : 0;
  const iterationLength = hasLength ? length : [...properties.keys()].reduce((maximum, key) => {
    const index = typeof key === 'string' ? canonicalArrayIndex(key) : undefined;
    return index === undefined ? maximum : Math.max(maximum, index + 1);
  }, 0);
  let dense = hasLength;

  for (const property of properties.values()) {
    if (property.key === 'length') continue;
    if (typeof property.key === 'symbol') {
      dense = false;
      continue;
    }
    const index = canonicalArrayIndex(property.key);
    if (index === undefined || index >= length || !property.descriptor || !('value' in property.descriptor)
      || property.failed || property.missingDescriptor) {
      dense = false;
    }
  }
  for (let index = 0; index < length; index += 1) {
    const property = properties.get(String(index));
    if (!property?.descriptor || !('value' in property.descriptor) || property.failed) {
      dense = false;
      break;
    }
  }

  if (dense) {
    const encoded: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = properties.get(String(index))!.descriptor!;
      encoded.push(encodeValue((descriptor as { value: unknown }).value, pointerChild(pointer, index), context));
    }
    return encoded;
  }

  const encoded = dictionary();
  encoded.$type = 'array-properties';
  encoded.length = hasLength ? length : propertyFailure(
    'getOwnPropertyDescriptor',
    lengthProperty?.failed ? lengthProperty.failure : new Error('length descriptor unavailable or not numeric data'),
    pointerChild(pointer, 'length'),
    context,
    value,
  );
  const items: Dictionary[] = [];
  const itemIndexes = new Set<number>();
  const extra = dictionary();
  const symbols: Dictionary[] = [];
  let extraCount = 0;

  for (let index = 0; index < iterationLength; index += 1) {
    const key = String(index);
    const property = properties.get(key);
    if (!property) continue; // A hole is not an item with value undefined.
    itemIndexes.add(index);
    const item = dictionary();
    item.index = index;
    const itemPointer = pointerChild(pointerChild(pointerChild(pointer, 'items'), items.length), 'value');
    if (property.failed) {
      item.value = propertyFailure('getOwnPropertyDescriptor', property.failure, itemPointer, context, value);
    } else if (property.missingDescriptor || !property.descriptor) {
      item.value = propertyFailure('getOwnPropertyDescriptor', new Error('descriptor unavailable'), itemPointer, context, value);
    } else {
      item.value = 'value' in property.descriptor
        ? encodeValue(property.descriptor.value, itemPointer, context)
        : accessorFact(property.descriptor);
    }
    items.push(item);
  }

  for (const property of properties.values()) {
    const key = property.key;
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = canonicalArrayIndex(key);
      if (index !== undefined && itemIndexes.has(index)) continue;
    }
    const propertyPointer = typeof key === 'symbol'
      ? pointerChild(pointerChild(pointerChild(pointer, 'symbols'), symbols.length), 'value')
      : pointerChild(pointerChild(pointer, 'properties'), key);
    let encodedProperty: unknown;
    if (property.failed) {
      encodedProperty = propertyFailure('getOwnPropertyDescriptor', property.failure, propertyPointer, context, value);
    } else if (property.missingDescriptor || !property.descriptor) {
      encodedProperty = propertyFailure('getOwnPropertyDescriptor', new Error('descriptor unavailable'), propertyPointer, context, value);
    } else if (typeof key === 'string' && context.policy === 'diagnostic' && isCredentialKey(key)) {
      encodedProperty = redactCredentialKey(propertyPointer, context);
    } else {
      encodedProperty = 'value' in property.descriptor
        ? encodeValue(property.descriptor.value, propertyPointer, context)
        : accessorFact(property.descriptor);
    }
    if (typeof key === 'symbol') {
      symbols.push({ key: symbolFact(key, pointerChild(pointerChild(pointerChild(pointer, 'symbols'), symbols.length), 'key'), context), value: encodedProperty });
    } else {
      extra[key] = encodedProperty;
      extraCount += 1;
    }
  }
  encoded.items = items;
  if (extraCount > 0) encoded.properties = extra;
  if (symbols.length > 0) encoded.symbols = symbols;
  return encoded;
}

function encodeUint8Array(value: Uint8Array, pointer: string, context: EncodeContext): Dictionary {
  const buffer = Reflect.apply(uint8BufferGetter, value, []) as ArrayBufferLike;
  const offset = Reflect.apply(uint8OffsetGetter, value, []) as number;
  const length = Reflect.apply(uint8LengthGetter, value, []) as number;
  const bytes = Buffer.from(buffer, offset, length);
  return encodeBytes(bytes, pointer, context);
}

function encodeArrayBuffer(value: ArrayBuffer, pointer: string, context: EncodeContext): Dictionary {
  const length = Reflect.apply(arrayBufferLengthGetter, value, []) as number;
  const copy = Reflect.apply(arrayBufferSlice, value, [0, length]) as ArrayBuffer;
  return encodeBytes(Buffer.from(copy), pointer, context);
}

function encodeBytes(bytes: Buffer, pointer: string, context: EncodeContext): Dictionary {
  let output = bytes;
  let redacted = false;
  if (context.policy === 'diagnostic') {
    for (const secret of context.secrets) {
      if (!secret) continue;
      const needle = Buffer.from(secret, 'utf8');
      if (needle.length === 0) continue;
      const replacement = Buffer.from(CREDENTIAL_KEY_MARKER, 'utf8');
      const chunks: Buffer[] = [];
      let count = 0;
      let start = 0;
      let found = output.indexOf(needle, start);
      while (found !== -1) {
        chunks.push(output.subarray(start, found), replacement);
        count += 1;
        start = found + needle.length;
        found = output.indexOf(needle, start);
      }
      if (count === 0) continue;
      chunks.push(output.subarray(start));
      output = Buffer.concat(chunks);
      redacted = true;
      context.redactions.secret_paths.push(pointer);
      context.redactions.secret_count += count;
    }
  }
  return {
    $type: redacted ? 'bytes-redacted' : 'bytes',
    encoding: 'base64',
    value: output.toString('base64'),
  };
}

function encodeDate(value: Date): Dictionary {
  const milliseconds = Date.prototype.getTime.call(value) as number;
  return {
    $type: 'date',
    iso: Number.isNaN(milliseconds) ? 'Invalid Date' : Date.prototype.toISOString.call(value) as string,
  };
}

function encodeMap(value: Map<unknown, unknown>, pointer: string, context: EncodeContext): Dictionary {
  try {
    const iterator = Map.prototype.entries.call(value);
    const entries: Dictionary[] = [];
    while (true) {
      const step = iterator.next();
      if (step.done) break;
      const pair = step.value;
      const entryPointer = pointerChild(pointerChild(pointer, 'entries'), entries.length);
      entries.push({
        key: encodeValue(pair[0], pointerChild(entryPointer, 'key'), context),
        value: encodeValue(pair[1], pointerChild(entryPointer, 'value'), context),
      });
    }
    return { $type: 'map', entries };
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    return serializationFailure('map_entries', error, pointer, context);
  }
}

function encodeSet(value: Set<unknown>, pointer: string, context: EncodeContext): Dictionary {
  try {
    const iterator = Set.prototype.values.call(value);
    const values: unknown[] = [];
    while (true) {
      const step = iterator.next();
      if (step.done) break;
      values.push(encodeValue(step.value, pointerChild(pointerChild(pointer, 'values'), values.length), context));
    }
    return { $type: 'set', values };
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    return serializationFailure('set_values', error, pointer, context);
  }
}

function makeEnvelope(
  context: EncodeContext,
  value: unknown,
): Dictionary {
  context.redactions.total_count = context.redactions.key_count + context.redactions.secret_count;
  const envelope = dictionary();
  envelope.$encoding = ENCODING;
  envelope.policy = context.policy === 'diagnostic' ? DIAGNOSTIC_POLICY : RESPONSE_POLICY;
  envelope.completeness = context.completeness;
  envelope.value = value;
  envelope.redactions = context.redactions;
  return envelope;
}

function finalFailureEnvelope(context: EncodeContext, stage: string, error: unknown): Dictionary {
  markPartial(context);
  const value = dictionary();
  value.$type = 'serialization_failure';
  value.stage = stage;
  try {
    value.error = describeFailure(error, '/error', context, stage);
  } catch {
    // silent: the caller receives an explicit non-throwing inspection failure.
    value.error = inspectionFailure(stage, error);
  }
  return makeEnvelope(context, value);
}

/** Encode one evidence payload without ever invoking user code or throwing. */
export function encodeEvidencePayload(payload: unknown, options: EncodingOptions): string {
  const context: EncodeContext = {
    policy: options.policy,
    secrets: options.policy === 'diagnostic' && options.secret ? [options.secret] : [],
    redactions: {
      policy: options.policy === 'diagnostic' ? DIAGNOSTIC_POLICY : RESPONSE_POLICY,
      key_paths: [],
      key_count: 0,
      secret_paths: [],
      secret_count: 0,
      total_count: 0,
    },
    completeness: 'complete',
    seen: new Map(),
    describing: new Set(),
  };

  let envelope: Dictionary;
  try {
    envelope = makeEnvelope(context, encodeValue(payload, '', context));
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    envelope = finalFailureEnvelope(context, 'encode', error);
  }
  try {
    return JSON.stringify(envelope);
  } catch (error) {
    // silent: the failure is converted into an explicit partial/inspection tag.
    try {
      return JSON.stringify(finalFailureEnvelope(context, 'stringify', error));
    } catch {
    // silent: the caller receives an explicit non-throwing inspection failure.
      // Last-resort fixed data: no input value, error string or dynamic key is
      // interpolated here, so even a failed failure description cannot escape.
      return JSON.stringify({
        $encoding: ENCODING,
        policy: context.policy === 'diagnostic' ? DIAGNOSTIC_POLICY : RESPONSE_POLICY,
        completeness: 'partial',
        value: {
          $type: 'serialization_failure',
          stage: 'stringify',
          error: { $type: 'inspection-failure', stage: 'stringify', valueType: 'unknown', reason: 'error_description_failed' },
        },
        redactions: {
          policy: context.policy === 'diagnostic' ? DIAGNOSTIC_POLICY : RESPONSE_POLICY,
          key_paths: [], key_count: 0, secret_paths: [], secret_count: 0, total_count: 0,
        },
      });
    }
  }
}
