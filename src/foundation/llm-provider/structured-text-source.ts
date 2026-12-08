/** @module L1.LLMProvider.StructuredTextSource */
import { unsupported } from './input-projection-error.js';

const STRING_FRAGMENT_CODE_POINTS = 4_096;

type Frame =
  | { kind: 'value'; value: unknown }
  | { kind: 'array'; value: unknown[]; index: number }
  | { kind: 'object'; value: Record<string, unknown>; keys: string[]; index: number }
  | { kind: 'leave'; value: object };

function escapedCharacter(character: string, codePoint: number): string {
  switch (codePoint) {
    case 0x08: return '\\b';
    case 0x09: return '\\t';
    case 0x0a: return '\\n';
    case 0x0c: return '\\f';
    case 0x0d: return '\\r';
    case 0x22: return '\\"';
    case 0x5c: return '\\\\';
    default:
      if (codePoint < 0x20 || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        return `\\u${codePoint.toString(16).padStart(4, '0')}`;
      }
      return character;
  }
}

/** Match well-formed JSON.stringify string escaping without materializing the result. */
function* quotedString(value: string): Generator<string> {
  yield '"';
  let fragment = '';
  let codePoints = 0;
  for (const character of value) {
    fragment += escapedCharacter(character, character.codePointAt(0) as number);
    codePoints += 1;
    if (codePoints === STRING_FRAGMENT_CODE_POINTS) {
      yield fragment;
      fragment = '';
      codePoints = 0;
    }
  }
  if (fragment) yield fragment;
  yield '"';
}

/**
 * Iteratively project JSON-compatible values. Only the current key list, traversal
 * stack and small string fragments are retained; no aggregate JSON string is built.
 */
export function* structuredTextSource(
  value: unknown,
  keyOrder: 'sorted' | 'insertion',
): Generator<string> {
  const stack: Frame[] = [{ kind: 'value', value }];
  const ancestors = new Set<object>();

  while (stack.length > 0) {
    const frame = stack.pop() as Frame;
    if (frame.kind === 'leave') {
      ancestors.delete(frame.value);
      continue;
    }
    if (frame.kind === 'array') {
      if (frame.index === frame.value.length) {
        yield ']';
        continue;
      }
      if (frame.index > 0) yield ',';
      const item = frame.value[frame.index];
      frame.index += 1;
      stack.push(frame, { kind: 'value', value: item });
      continue;
    }
    if (frame.kind === 'object') {
      if (frame.index === frame.keys.length) {
        yield '}';
        continue;
      }
      if (frame.index > 0) yield ',';
      const key = frame.keys[frame.index];
      frame.index += 1;
      for (const fragment of quotedString(key)) yield fragment;
      yield ':';
      stack.push(frame, { kind: 'value', value: frame.value[key] });
      continue;
    }

    const current = frame.value;
    if (current === null) {
      yield 'null';
      continue;
    }
    if (typeof current === 'string') {
      for (const fragment of quotedString(current)) yield fragment;
      continue;
    }
    if (typeof current === 'boolean') {
      yield String(current);
      continue;
    }
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) unsupported('invalid_structured_content');
      yield JSON.stringify(current);
      continue;
    }
    if (typeof current !== 'object') unsupported('invalid_structured_content');
    if (ancestors.has(current)) unsupported('cyclic_structured_content');
    const prototype: unknown = Object.getPrototypeOf(current);
    if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null) {
      unsupported('invalid_structured_content');
    }

    ancestors.add(current);
    stack.push({ kind: 'leave', value: current });
    if (Array.isArray(current)) {
      yield '[';
      stack.push({ kind: 'array', value: current, index: 0 });
    } else {
      const record = current as Record<string, unknown>;
      const keys = Object.keys(record);
      if (keyOrder === 'sorted') keys.sort();
      yield '{';
      stack.push({ kind: 'object', value: record, keys, index: 0 });
    }
  }
}
