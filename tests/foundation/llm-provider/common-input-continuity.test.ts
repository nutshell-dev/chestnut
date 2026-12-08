import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  commonFixedTextSources,
  commonInputTextSources,
  commonMessageTextSources,
} from '../../../src/foundation/llm-provider/common-input-projection.js';
import { CommonInputProjectionUnsupported } from '../../../src/foundation/llm-provider/input-projection-error.js';
import { structuredTextSource } from '../../../src/foundation/llm-provider/structured-text-source.js';
import type {
  CompleteInput,
  CompleteInputMessage,
  CompleteInputTool,
} from '../../../src/foundation/llm-provider/input-meter-types.js';

function joinSource(source: Iterable<string>): string {
  let text = '';
  for (const fragment of source) text += fragment;
  return text;
}

function joinSources(sources: Iterable<Iterable<string>>): string[] {
  const texts: string[] = [];
  for (const source of sources) texts.push(joinSource(source));
  return texts;
}

function consumeUnits(sources: Iterable<Iterable<string>>): { sources: number; units: number } {
  let sourceCount = 0;
  let units = 0;
  for (const source of sources) {
    sourceCount += 1;
    for (const fragment of source) units += fragment.length;
  }
  return { sources: sourceCount, units };
}

function deepJson(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let index = 0; index < depth; index += 1) value = { child: value };
  return value;
}

function stableReference(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableReference).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key =>
    `${JSON.stringify(key)}:${stableReference(record[key])}`).join(',')}}`;
}

describe('common input streaming projection', () => {
  it.each([4_096, 4_097, 4_103, 20_000])('R01 consumes all %i messages without an aggregate quota', count => {
    const messages = Array.from({ length: count }, (_, index) => ({
      role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
      content: `message-${index}`,
    }));
    expect(consumeUnits(commonInputTextSources({ messages }))).toEqual({
      sources: count,
      units: messages.reduce((sum, message) => sum + message.content.length, 0),
    });
  });

  it('R02 consumes both sides of the former 64 MiB input boundary and the final sentinel', () => {
    for (const size of [64 * 1024 * 1024, 64 * 1024 * 1024 + 1]) {
      const content = `${'x'.repeat(size - 8)}-the-end`;
      expect(consumeUnits(commonInputTextSources({
        messages: [{ role: 'user', content }],
      }))).toEqual({ sources: 1, units: size });
    }
  });

  it.each([256, 257, 1_024])('R03 consumes every field of all %i tools in declaration order', count => {
    const tools: CompleteInputTool[] = Array.from({ length: count }, (_, index) => ({
      name: `tool-${index}`,
      description: `description-${index}`,
      input_schema: { index, type: 'object' },
    }));
    const texts = joinSources(commonFixedTextSources({ tools }));
    expect(texts).toHaveLength(count * 3);
    expect(texts.slice(-3)).toEqual([
      `tool-${count - 1}`,
      `description-${count - 1}`,
      stableReference(tools[count - 1].input_schema),
    ]);
    expect(texts.slice(0, 3)).toEqual(['tool-0', 'description-0', stableReference(tools[0].input_schema)]);
  });

  it.each([256, 257, 1_024])('R04 preserves all %i text/tool-result blocks and their order', count => {
    const content = Array.from({ length: count }, (_, index) => index % 2 === 0
      ? { type: 'text', text: `text-${index}` }
      : { type: 'tool_result', content: [{ type: 'text', text: `result-${index}` }] });
    const texts = joinSources(commonMessageTextSources({ role: 'user', content }));
    expect(texts).toHaveLength(count);
    expect(texts[0]).toBe('text-0');
    expect(texts[count - 1]).toBe(`${count % 2 === 0 ? 'result' : 'text'}-${count - 1}`);
    expect(texts).toEqual(content.map((_, index) => `${index % 2 === 0 ? 'text' : 'result'}-${index}`));
  });

  it.each([31, 32, 33, 1_000])('R05 projects finite structured content at depth %i', depth => {
    const text = joinSource(structuredTextSource(deepJson(depth), 'sorted'));
    expect(text).toContain('"leaf"');
    expect(text).toHaveLength(depth * '{"child":'.length + '"leaf"'.length + depth);
    if (depth <= 33) expect(text).toBe(stableReference(deepJson(depth)));
  });

  it('R05 traverses deeply nested tool_result content and distinguishes cycles from shared references', () => {
    let content: unknown = 'nested-leaf';
    for (let depth = 0; depth < 1_000; depth += 1) {
      content = [{ type: 'tool_result', content }];
    }
    expect(joinSources(commonMessageTextSources({ role: 'user', content }))).toEqual(['nested-leaf']);

    const shared = { value: 'shared' };
    expect(joinSource(structuredTextSource([shared, shared], 'sorted'))).toBe(
      '[{"value":"shared"},{"value":"shared"}]',
    );
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => consumeUnits([structuredTextSource(cyclic, 'sorted')])).toThrowError(
      expect.objectContaining({ reason: 'cyclic_structured_content' }),
    );
    const cyclicContent: unknown[] = [];
    cyclicContent.push({ type: 'tool_result', content: cyclicContent });
    expect(() => joinSources(commonMessageTextSources({ role: 'user', content: cyclicContent }))).toThrowError(
      expect.objectContaining({ reason: 'cyclic_content' }),
    );
  });

  it.each([9_999, 10_000, 10_001, 50_000])('R06 emits all %i structured nodes without a node budget', count => {
    expect(consumeUnits([structuredTextSource(Array.from({ length: count }, () => 0), 'sorted')])).toEqual({
      sources: 1,
      units: count * 2 + 1,
    });
  });

  it('R07 matches an independent streaming hash across the former 4 MiB JSON boundary', () => {
    for (const size of [4 * 1024 * 1024, 4 * 1024 * 1024 + 1]) {
      const value = 'j'.repeat(size);
      const actual = createHash('sha256');
      let units = 0;
      for (const fragment of structuredTextSource({ payload: value }, 'sorted')) {
        actual.update(fragment);
        units += fragment.length;
      }
      const expected = createHash('sha256')
        .update('{"payload":"')
        .update(value)
        .update('"}')
        .digest('hex');
      expect(actual.digest('hex')).toBe(expected);
      expect(units).toBe(size + '{"payload":""}'.length);
    }
  });

  it('R07 preserves JSON escaping, key order, numbers, and empty containers on small references', () => {
    const values: unknown[] = [
      { z: '"\\\b\f\n\r\t\0\u001f', a: '😀\ud800\udfff' },
      [-0, 0, 1.5, true, false, null, [], {}],
    ];
    for (const value of values) {
      expect(joinSource(structuredTextSource(value, 'sorted'))).toBe(stableReference(value));
    }
    expect(joinSource(structuredTextSource({ z: 1, a: 2 }, 'insertion'))).toBe('{"z":1,"a":2}');
  });

  it.each([undefined, () => 0, Symbol('x'), 1n, Number.NaN, Number.POSITIVE_INFINITY, new Date(0)])(
    'R09 rejects an uninterpretable structured value instead of dropping it',
    value => {
      expect(() => consumeUnits([structuredTextSource(value, 'sorted')])).toThrowError(
        CommonInputProjectionUnsupported,
      );
    },
  );

  it('R09 validates late content only as the lazy consumer reaches it', () => {
    const input: CompleteInput = { messages: [{ role: 'user', content: [
      { type: 'text', text: 'valid-prefix' },
      { type: 'unknown', value: 'invalid-tail' },
    ] }] };
    const sources = commonInputTextSources(input);
    const first = sources.next();
    expect(first.done).toBe(false);
    expect(joinSource(first.value as Iterable<string>)).toBe('valid-prefix');
    expect(() => sources.next()).toThrowError(expect.objectContaining({ reason: 'non_text_content' }));
  });

  it('keeps fixed/message projection validation in their own scopes', () => {
    expect(() => joinSources(commonFixedTextSources({
      system: 1 as unknown as string,
    }))).toThrowError(expect.objectContaining({ reason: 'non_text_system' }));
    expect(() => joinSources(commonMessageTextSources({
      role: 'invalid' as 'user', content: '',
    }))).toThrowError(expect.objectContaining({ reason: 'role:invalid' }));
    expect(() => joinSources(commonInputTextSources({
      system: 'outer', messages: [{ role: 'system', content: 'inner' }],
    }))).toThrowError(expect.objectContaining({ reason: 'duplicate_system' }));
  });
});
