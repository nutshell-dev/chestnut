import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ts from 'typescript';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../../utils/temp.js';

let temporaryDirectory: string;
let clockModuleUrl: string;

// Bound both the child process and the exit assertion to the same short integration-test budget.
const CLOCK_PROCESS_TIMEOUT_MS = 3_000;

beforeAll(() => {
  temporaryDirectory = createTrackedTempDirSync('chestnut-clock-');
  const sourceDirectory = resolve('src/foundation/clock');
  for (const name of ['validation', 'system-clock']) {
    const source = readFileSync(join(sourceDirectory, `${name}.ts`), 'utf8');
    const output = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
    }).outputText.replace("from './validation.js'", "from './validation.mjs'");
    writeFileSync(join(temporaryDirectory, `${name}.mjs`), output);
  }
  clockModuleUrl = pathToFileURL(join(temporaryDirectory, 'system-clock.mjs')).href;
});

afterAll(() => {
  cleanupTempDirSync(temporaryDirectory);
});

function runClockProcess(body: string): void {
  const script = `import { createSystemClock } from ${JSON.stringify(clockModuleUrl)};\n${body}`;
  const startedAt = Date.now();
  execFileSync(process.execPath, ['--input-type=module', '--eval', script], {
    stdio: 'pipe',
    timeout: CLOCK_PROCESS_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  });
  expect(Date.now() - startedAt).toBeLessThan(CLOCK_PROCESS_TIMEOUT_MS);
}

describe('systemClock process lifetime', () => {
  it('does not keep a child process alive when keepAlive is false', () => {
    runClockProcess(`
      const clock = createSystemClock();
      clock.scheduleAfter(60_000, () => { throw new Error('must not fire'); }, { keepAlive: false });
    `);
  });

  it('exits after cancelling a keep-alive timer', () => {
    runClockProcess(`
      const clock = createSystemClock();
      const handle = clock.scheduleAfter(60_000, () => { throw new Error('must not fire'); });
      // Cancel shortly after startup without making the process-exit assertion timing-sensitive.
      const CANCEL_AFTER_MS = 200;
      setTimeout(() => handle.cancel(), CANCEL_AFTER_MS);
    `);
  });
});
