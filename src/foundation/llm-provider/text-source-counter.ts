/** @module L1.LLMProvider.TextSourceCounter */

export const TEXT_COUNTER_REVISION = 'source-codepoint-chunks-25000-v1' as const;
export const TEXT_COUNTER_CHUNK_CODE_POINTS = 25_000;

export interface TextSourceCountCache {
  read(text: string): number | undefined;
  write(text: string, count: number): void;
}

export class TextSourceCounterUnsupported extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'TextSourceCounterUnsupported';
  }
}

function assertCount(count: number): void {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new TextSourceCounterUnsupported('invalid_encoder_count');
  }
}

/**
 * Return the trailing `maxCodePoints` Unicode code points of `text` without
 * allocating an intermediate code-point array. Matches `[...text].slice(-n).join('')`
 * for all `n > 0`, including surrogate pairs and unpaired surrogates.
 */
function trailingCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || text.length === 0) return '';
  let index = text.length;
  let remaining = maxCodePoints;
  while (index > 0 && remaining > 0) {
    index -= 1;
    const unit = text.charCodeAt(index);
    if (unit >= 0xdc00 && unit <= 0xdfff && index > 0) {
      const prev = text.charCodeAt(index - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        index -= 1;
      }
    }
    remaining -= 1;
  }
  return text.slice(index);
}

const frozenMaximumTailCache = new WeakMap<readonly string[], number>();

function computeMaximumTailCodePoints(forbidden: readonly string[]): number {
  let maximum = 0;
  for (const token of forbidden) {
    const tail = [...token].length - 1;
    if (tail > maximum) maximum = tail;
  }
  return maximum;
}

function resolveMaximumTailCodePoints(forbidden: readonly string[]): number {
  if (forbidden.length === 0) return 0;
  if (!Object.isFrozen(forbidden)) return computeMaximumTailCodePoints(forbidden);
  const cached = frozenMaximumTailCache.get(forbidden);
  if (cached !== undefined) return cached;
  const computed = computeMaximumTailCodePoints(forbidden);
  frozenMaximumTailCache.set(forbidden, computed);
  return computed;
}

/**
 * Count one complete logical source. Fragment boundaries never determine encoder
 * chunks; at most one 25,000-code-point chunk and a short control tail are retained.
 */
export function countTextSource(
  fragments: Iterable<string>,
  encodeCount: (text: string) => number,
  forbidden: readonly string[],
  cache?: TextSourceCountCache,
): number {
  const maximumTailCodePoints = resolveMaximumTailCodePoints(forbidden);
  let chunk = '';
  let chunkCodePoints = 0;
  let controlTail = '';
  let pendingHighSurrogate = '';
  let total = 0;

  const flush = (): void => {
    if (!chunk) return;
    scanControls(chunk);
    const cached = cache?.read(chunk);
    if (cached !== undefined) {
      assertCount(cached);
      total += cached;
    } else {
      const count = encodeCount(chunk);
      assertCount(count);
      cache?.write(chunk, count);
      total += count;
    }
    if (!Number.isSafeInteger(total)) throw new TextSourceCounterUnsupported('token_count_overflow');
    chunk = '';
    chunkCodePoints = 0;
  };

  const scanControls = (text: string): void => {
    if (forbidden.length === 0) return;
    const scanned = controlTail + text;
    for (const token of forbidden) {
      if (token && scanned.includes(token)) {
        throw new TextSourceCounterUnsupported(`control_token_in_text:${token}`);
      }
    }
    controlTail = trailingCodePoints(scanned, maximumTailCodePoints);
  };

  const appendCharacter = (character: string): void => {
    chunk += character;
    chunkCodePoints += 1;
    if (chunkCodePoints === TEXT_COUNTER_CHUNK_CODE_POINTS) flush();
  };

  /** Append a run with no UTF-16 surrogate code units; one unit is one code point. */
  const appendRun = (run: string): void => {
    let offset = 0;
    while (offset < run.length) {
      const length = Math.min(run.length - offset, TEXT_COUNTER_CHUNK_CODE_POINTS - chunkCodePoints);
      const part = run.slice(offset, offset + length);
      chunk += part;
      chunkCodePoints += length;
      offset += length;
      if (chunkCodePoints === TEXT_COUNTER_CHUNK_CODE_POINTS) flush();
    }
  };

  for (const fragment of fragments) {
    let index = 0;
    while (index < fragment.length) {
      const codeUnit = fragment.charCodeAt(index);
      if (pendingHighSurrogate) {
        if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
          appendCharacter(pendingHighSurrogate + fragment[index]);
          pendingHighSurrogate = '';
          index += 1;
          continue;
        }
        appendCharacter(pendingHighSurrogate);
        pendingHighSurrogate = '';
        continue;
      }
      if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
        pendingHighSurrogate = fragment[index];
        index += 1;
        continue;
      }
      if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
        appendCharacter(fragment[index]);
        index += 1;
        continue;
      }

      const start = index;
      index += 1;
      while (index < fragment.length) {
        const next = fragment.charCodeAt(index);
        if (next >= 0xd800 && next <= 0xdfff) break;
        index += 1;
      }
      appendRun(fragment.slice(start, index));
    }
  }
  if (pendingHighSurrogate) appendCharacter(pendingHighSurrogate);
  flush();
  return total;
}
