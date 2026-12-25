import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import ts from 'typescript';
import { cleanupTempDirSync, createTrackedTempDirSync } from '../../utils/temp.js';

let temporaryDirectory: string;
let clockModuleUrl: string;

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
    timeout: 3_000,
    killSignal: 'SIGKILL',
  });
  expect(Date.now() - startedAt).toBeLessThan(3_000);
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
      setTimeout(() => handle.cancel(), 200);
    `);
  });
});
