import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stepUrl = new URL('../../../src/foundation/process-exec/termination-step.ts', import.meta.url);
const barrelUrl = new URL('../../../src/foundation/process-exec/index.ts', import.meta.url);

describe('stepwise termination public boundary', () => {
  it('exports the neutral entry point through the owner barrel only', () => {
    const barrel = readFileSync(barrelUrl, 'utf8');
    expect(barrel).toMatch(
      /export\s*\{[^}]*\badvanceTermination\b[^}]*\bbeginTermination\b[^}]*\}\s*from\s*'\.\/termination-step\.js';/,
    );
    expect(barrel).toMatch(/TerminationCheckpoint/);
    expect(barrel).toMatch(/TerminationTiming/);
    expect(barrel).toMatch(/TerminationStep/);
    expect(barrel).not.toMatch(
      /decodeTerminationCheckpoint|encodeTerminationCheckpoint|prepareTerm|prepareKill|resolvePending/,
    );
  });

  it('keeps the step module free of upper layers and owner inputs', () => {
    const source = readFileSync(stepUrl, 'utf8');
    const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map(match => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.every(specifier => specifier?.startsWith('./'))).toBe(true);
    expect(source).not.toMatch(/ownerJournal|beforeSignal|clawId|generationId/);
  });
});
