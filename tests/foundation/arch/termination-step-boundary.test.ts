import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  beginTermination,
  type ProcessRef,
  type TerminationTiming,
} from '../../../src/foundation/process-exec/index.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const stepUrl = new URL('../../../src/foundation/process-exec/termination-step.ts', import.meta.url);
const barrelUrl = new URL('../../../src/foundation/process-exec/index.ts', import.meta.url);

// Never executed: the TypeScript program below proves each owner-shaped input is
// rejected at compile time (an unused @ts-expect-error is itself an error).
export function rejectedStepSurface(ref: ProcessRef, timing: TerminationTiming): void {
  // @ts-expect-error bare PID numbers never enter the neutral step surface
  beginTermination(4242, timing);
  // @ts-expect-error timing requires grace, confirm and poll measurements
  beginTermination(ref, { graceMs: 1, confirmMs: 1 });
  // @ts-expect-error owner journal fields are not L1 input
  beginTermination(ref, { ...timing, ownerJournal: 'owner-private' });
  // @ts-expect-error upper-layer callbacks are not L1 input
  beginTermination(ref, { ...timing, beforeSignal: () => undefined });
}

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

  it('compiles the neutral signature and rejects owner inputs', () => {
    const config = ts.readConfigFile(path.join(repoRoot, 'tsconfig.json'), ts.sys.readFile);
    expect(config.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, repoRoot);
    const program = ts.createProgram({
      rootNames: [fileURLToPath(import.meta.url)],
      options: { ...parsed.options, noEmit: true, rootDir: undefined },
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    expect(diagnostics.map(diagnostic => ({
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
    }))).toEqual([]);
  });
});
