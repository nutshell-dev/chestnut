import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as clockBarrel from '../../../src/foundation/clock/index.js';

const clockDirectory = resolve('src/foundation/clock');

function source(name: string): string {
  return readFileSync(join(clockDirectory, name), 'utf8');
}

describe('L1 Clock static boundary', () => {
  it('keeps every source import inside the Clock module', () => {
    const files = readdirSync(clockDirectory).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) {
      const imports = [...source(name).matchAll(/from\s+['"]([^'"]+)['"]/g)];
      for (const match of imports) {
        expect(match[1], `${name} must only import module-local files`).toMatch(/^\.\//);
        expect(match[1]).not.toContain('../');
      }
    }
  });

  it('does not leak host timer implementation details through the barrel', () => {
    const barrel = source('index.ts');
    for (const forbidden of [
      'createSegmentedClock',
      'SegmentedClockRuntime',
      'MAX_SINGLE_TIMER_DELAY_MS',
      'NodeJS',
      'Timeout',
      'unref',
      'setImmediate',
      'yieldTurn',
    ]) {
      expect(barrel).not.toContain(forbidden);
    }
  });

  it('keeps the Clock interface at exactly three operations', () => {
    const types = source('types.ts');
    const body = /export interface Clock \{([\s\S]*?)\n\}/.exec(types)?.[1];
    expect(body).toBeDefined();
    const methods = [...(body ?? '').matchAll(/^ {2}([A-Za-z]\w*)\(/gm)].map((match) => match[1]);
    expect(methods).toEqual(['nowMs', 'monotonicMs', 'scheduleAfter']);
    expect(types).not.toContain('NodeJS');
  });

  it('exports only the protocol-neutral runtime surface', () => {
    expect(Object.keys(clockBarrel).sort()).toEqual([
      'createSystemClock',
      'scheduleInterval',
      'sleep',
      'systemClock',
    ]);
  });
});
