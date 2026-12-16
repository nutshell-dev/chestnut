import { expect } from 'vitest';

const DIFF_PREVIEW_WINDOW_BYTES = 16;

function findFirstDiffOffset(actual: Buffer, expected: Buffer): number {
  const minLength = Math.min(actual.length, expected.length);
  for (let offset = 0; offset < minLength; offset += 1) {
    if (actual[offset] !== expected[offset]) return offset;
  }
  return minLength;
}

/** Compare Buffers byte-for-byte without constructing a large deep-equality diff. */
export function expectBuffersEqual(actual: Buffer, expected: Buffer, label?: string): void {
  expect(Buffer.isBuffer(actual), label ? `${label}: actual must be a Buffer` : 'actual must be a Buffer').toBe(true);
  expect(Buffer.isBuffer(expected), label ? `${label}: expected must be a Buffer` : 'expected must be a Buffer').toBe(true);
  if (actual.equals(expected)) return;

  const offset = findFirstDiffOffset(actual, expected);
  const start = Math.max(0, offset - DIFF_PREVIEW_WINDOW_BYTES);
  const end = offset + DIFF_PREVIEW_WINDOW_BYTES;
  const prefix = label ? `${label}: ` : '';
  expect.fail(
    `${prefix}Buffer mismatch (actual=${actual.length}B, expected=${expected.length}B, firstDiffOffset=${offset}, ` +
    `actual[${start}..${Math.min(actual.length, end)}]=${actual.subarray(start, end).toString('hex')}, ` +
    `expected[${start}..${Math.min(expected.length, end)}]=${expected.subarray(start, end).toString('hex')})`,
  );
}
