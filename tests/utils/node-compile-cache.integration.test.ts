import { afterEach, describe, expect, it } from 'vitest';
import type { TestContext } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { configureChildCompileCache } from '../../.config/vitest-global-setup.js';
import { TEST_CLI_PROCESS_TIMEOUT_MS } from '../helpers/test-timeouts.js';
import { runChildProcess } from './child-process.js';
import { cleanupTempDir, createTrackedTempDir } from './temp.js';

const roots: string[] = [];
const releases: Array<() => Promise<void>> = [];

afterEach(async () => {
  try {
    for (const release of releases.splice(0)) await release();
  } finally {
    await Promise.all(roots.splice(0).map(root => cleanupTempDir(root)));
  }
});

async function fixture() {
  const root = await createTrackedTempDir('node-compile-cache-');
  roots.push(root);
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_COMPILE_CACHE;
  delete env.NODE_DISABLE_COMPILE_CACHE;
  delete env.NODE_V8_COVERAGE;
  return { root, env };
}

function configure(root: string, coverage: boolean, env: NodeJS.ProcessEnv) {
  const release = configureChildCompileCache(root, coverage, env);
  releases.push(release);
  return release;
}

async function child(env: NodeJS.ProcessEnv, context: TestContext, file?: string) {
  return runChildProcess(process.execPath, ['--input-type=module', '-e', `
    import { getCompileCacheDir } from 'node:module';
    const value = ${file ? `(await import(${JSON.stringify(pathToFileURL(file).href)})).default` : 'null'};
    console.log(JSON.stringify({ directory: getCompileCacheDir() ?? null, value }));
  `], { env, signal: context.signal, timeoutMs: TEST_CLI_PROCESS_TIMEOUT_MS });
}

async function observe(env: NodeJS.ProcessEnv, context: TestContext, file?: string) {
  const result = await child(env, context, file);
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { directory: string | null; value: unknown };
}

describe('run-scoped child Node compile cache', () => {
  it('keeps the Vitest worker uncached while its child uses the cache, then removes the run root', async context => {
    const { root, env } = await fixture();
    const report = path.join(root, 'worker-report.json');
    const repoRoot = path.resolve(__dirname, '../..');
    const globalSetup = path.join(repoRoot, '.config/vitest-global-setup.ts');
    const workerSetup = path.join(repoRoot, '.config/vitest-child-cache.ts');
    const config = path.join(root, 'vitest.config.mjs');
    await writeFile(config, `export default { test: {
      root: ${JSON.stringify(root)}, include: ['worker.test.mjs'], globals: true,
      pool: 'threads', maxWorkers: 1,
      globalSetup: [${JSON.stringify(globalSetup)}],
      setupFiles: [${JSON.stringify(workerSetup)}]
    } };`);
    await writeFile(path.join(root, 'worker.test.mjs'), `
      import { getCompileCacheDir } from 'node:module';
      import { spawnSync } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      it('defers cache activation until the child starts', () => {
        expect(getCompileCacheDir()).toBeUndefined();
        expect(process.env.NODE_COMPILE_CACHE).toBeDefined();
        const child = spawnSync(process.execPath, ['-e',
          'console.log(require("node:module").getCompileCacheDir() ?? "disabled")'],
          { encoding: 'utf8', timeout: ${TEST_CLI_PROCESS_TIMEOUT_MS} });
        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
        expect(child.stdout.trim()).toContain(process.env.NODE_COMPILE_CACHE);
        writeFileSync(${JSON.stringify(report)}, JSON.stringify({ runRoot: process.env.CHESTNUT_RUN_ROOT }));
      });
    `);
    const result = await runChildProcess(process.execPath, [
      path.join(repoRoot, 'node_modules/vitest/vitest.mjs'), 'run', '--config', config,
    ], { env, cwd: repoRoot, signal: context.signal, timeoutMs: TEST_CLI_PROCESS_TIMEOUT_MS });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('error during close');
    const observation = JSON.parse(await readFile(report, 'utf8')) as { runRoot: string };
    expect(existsSync(observation.runRoot)).toBe(false);
  });

  it('reuses compiled modules without reusing process state or stale source', async context => {
    const { root, env } = await fixture();
    const release = configure(root, false, env);
    const cache = env.NODE_COMPILE_CACHE!;
    expect(path.dirname(cache)).toBe(root);
    const module = path.join(root, 'module.mjs');
    const source = (revision: string) => `
      globalThis.initializations = (globalThis.initializations ?? 0) + 1;
      export default { revision: ${JSON.stringify(revision)}, initializations: globalThis.initializations };
    `;
    await writeFile(module, source('first'));
    const first = await observe(env, context, module);
    expect(first.directory).not.toBeNull();
    expect(path.relative(cache, first.directory!)).not.toMatch(/^\.\./);
    expect(await readdir(first.directory!)).not.toEqual([]);
    expect(first.value).toEqual({ revision: 'first', initializations: 1 });
    expect(await observe(env, context, module)).toEqual(first);
    await writeFile(module, source('second'));
    expect((await observe(env, context, module)).value).toEqual({ revision: 'second', initializations: 1 });
    await writeFile(module, 'export default { broken syntax');
    const invalid = await child(env, context, module);
    expect(invalid.error, invalid.stderr).toBeUndefined();
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain('SyntaxError');

    const evidence = path.join(root, 'evidence.json');
    await writeFile(evidence, '{"retained":true}');
    await release();
    expect(existsSync(cache)).toBe(false);
    expect(await readFile(evidence, 'utf8')).toBe('{"retained":true}');
    expect(env.NODE_COMPILE_CACHE).toBeUndefined();
    expect(env.NODE_DISABLE_COMPILE_CACHE).toBeUndefined();
  });

  for (const kind of ['vitest', 'node'] as const) {
    it(`disables compilation cache for ${kind} coverage`, async context => {
      const { root, env } = await fixture();
      const external = path.join(root, 'external');
      await mkdir(external);
      env.NODE_COMPILE_CACHE = external;
      if (kind === 'node') env.NODE_V8_COVERAGE = path.join(root, 'coverage');
      const release = configure(root, kind === 'vitest', env);
      expect((await observe(env, context)).directory).toBeNull();
      expect(env.NODE_DISABLE_COMPILE_CACHE).toBe('1');
      await release();
      expect(env.NODE_DISABLE_COMPILE_CACHE).toBeUndefined();
      expect(env.NODE_COMPILE_CACHE).toBe(external);
      expect(existsSync(external)).toBe(true);
    });

  }

  it('uses but does not remove a caller-supplied active cache', async context => {
    const { root, env } = await fixture();
    const external = path.join(root, 'external');
    await mkdir(external);
    const sentinel = path.join(external, 'sentinel');
    await writeFile(sentinel, 'caller-owned');
    env.NODE_COMPILE_CACHE = external;
    const release = configure(root, false, env);
    const observation = await observe(env, context);
    expect(observation.directory).not.toBeNull();
    expect(path.relative(external, observation.directory!)).not.toMatch(/^\.\./);
    await release();
    expect(env.NODE_COMPILE_CACHE).toBe(external);
    expect(await readFile(sentinel, 'utf8')).toBe('caller-owned');
    expect(existsSync(path.join(root, '.node-compile-cache'))).toBe(false);
  });

  it('honors explicit disable and keeps caller-owned cache bytes', async context => {
    const { root, env } = await fixture();
    const external = path.join(root, 'external');
    await mkdir(external);
    const sentinel = path.join(external, 'sentinel');
    await writeFile(sentinel, 'caller-owned');
    env.NODE_COMPILE_CACHE = external;
    env.NODE_DISABLE_COMPILE_CACHE = '1';
    const release = configure(root, false, env);
    expect((await observe(env, context)).directory).toBeNull();
    await release();
    expect(env.NODE_DISABLE_COMPILE_CACHE).toBe('1');
    expect(env.NODE_COMPILE_CACHE).toBe(external);
    expect(await readFile(sentinel, 'utf8')).toBe('caller-owned');
    expect(existsSync(path.join(root, '.node-compile-cache'))).toBe(false);
  });
});
