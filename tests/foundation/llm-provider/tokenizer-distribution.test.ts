import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestContext } from 'vitest';
import { existsSync, realpathSync } from 'node:fs';
import { cp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'tsup';
import { TEST_CLI_PROCESS_TIMEOUT_MS } from '../../helpers/test-timeouts.js';
import { runChildProcess } from '../../utils/child-process.js';
import type { ChildProcessResult } from '../../utils/child-process.js';
import { cleanupTempDir, createTrackedTempDir } from '../../utils/temp.js';
import type { InputMeasurement } from '../../../src/foundation/llm-provider/input-meter-types.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const FIXTURE = path.join(REPO_ROOT, 'tests/fixtures/llm-provider/tokenizer-demand-entry.ts');
const DIST = path.join(REPO_ROOT, 'dist');
const FORMATS = ['esm', 'cjs'] as const;
const TOKENIZER_FILES = {
  deepseek: 'deepseek-v41.tokenizer.json',
  qwen: 'qwen3.8.tokenizer.json',
  glm: 'glm53.tokenizer.json',
  kimi: 'kimi-k3.tiktoken.json',
} as const;
const FAMILIES = [
  { family: 'deepseek', method: 'deepseek-v41-text' },
  { family: 'qwen', method: 'qwen3.8-text' },
  { family: 'glm', method: 'glm5.3-text' },
  { family: 'kimi', method: 'kimi-k3-text' },
] as const;

type Format = typeof FORMATS[number];
type Family = keyof typeof TOKENIZER_FILES;
interface BridgeObservation {
  importedAssets: string[];
  initialAssets: string[];
  afterMeasureAssets: string[] | null;
  afterRepeatAssets: string[] | null;
  importedRuntimes: string[];
  initialRuntimes: string[];
  afterMeasureRuntimes: string[] | null;
  afterRepeatRuntimes: string[] | null;
  descriptor: { method?: string; assetRevision?: string };
  result: InputMeasurement | null;
  repeated: InputMeasurement | null;
}

let artifactDir: string | undefined;
let childLaunchFailed = false;
const children: ChildProcessResult[] = [];

function artifacts(): string {
  if (!artifactDir) throw new Error('tokenizer distribution artifacts are not prepared');
  return artifactDir;
}

function findNodeModules(start: string): string | undefined {
  for (let current = start; ; current = path.dirname(current)) {
    const candidate = path.join(current, 'node_modules');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
  }
}

async function runNode(args: string[], context: TestContext, cwd = REPO_ROOT) {
  try {
    const result = await runChildProcess(process.execPath, args, {
      cwd,
      env: { ...process.env },
      timeoutMs: TEST_CLI_PROCESS_TIMEOUT_MS,
      signal: context.signal,
    });
    children.push(result);
    return result;
  } catch (error) {
    childLaunchFailed = true;
    throw error;
  }
}

function expectSuccess(result: ChildProcessResult): void {
  const output = `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`;
  expect(result.error, output).toBeUndefined();
  expect(result.status, output).toBe(0);
  expect(result.directChild.state, output).toBe('exited');
  expect(result.outputTruncated, output).toBe(false);
}

async function observeBridge(
  format: Format,
  family: Family | 'unknown',
  context: TestContext,
  action: 'inspect' | 'measure' = 'measure',
): Promise<BridgeObservation> {
  const extension = format === 'esm' ? 'js' : 'cjs';
  const result = await runNode([
    path.join(artifacts(), `tokenizer-demand-entry.${extension}`), family, action,
  ], context, artifacts());
  expectSuccess(result);
  return JSON.parse(result.stdout) as BridgeObservation;
}

function expectEstimated(observation: BridgeObservation, method: string): void {
  expect(observation.result).toMatchObject({ kind: 'estimated', method });
  expect(observation.repeated).toEqual(observation.result);
  if (observation.result?.kind !== 'estimated') {
    throw new Error(`expected an estimated result, received ${JSON.stringify(observation.result)}`);
  }
  expect(observation.result.tokens).toBeGreaterThan(0);
}

function expectOnlyAsset(observation: BridgeObservation, family: Family): void {
  expect(observation.afterMeasureAssets).toHaveLength(1);
  expect(realpathSync(observation.afterMeasureAssets![0])).toBe(
    realpathSync(path.join(artifacts(), 'tokenizers', TOKENIZER_FILES[family])),
  );
  expect(observation.afterRepeatAssets).toEqual(observation.afterMeasureAssets);
  expect(observation.afterMeasureRuntimes).toEqual([family === 'kimi' ? 'tiktoken' : 'huggingface']);
  expect(observation.afterRepeatRuntimes).toEqual(observation.afterMeasureRuntimes);
}

beforeAll(async () => {
  artifactDir = await createTrackedTempDir('tokenizer-distribution-');
  await build({
    entry: { 'tokenizer-demand-entry': FIXTURE },
    format: ['esm', 'cjs'],
    outDir: artifactDir,
    config: false,
    clean: true,
    bundle: true,
    splitting: false,
    platform: 'node',
    target: 'node18',
    sourcemap: false,
    dts: false,
  });
  await writeFile(path.join(artifactDir, 'package.json'), '{"type":"module"}\n');
  await cp(DIST, artifactDir, { recursive: true });
  const nodeModules = findNodeModules(REPO_ROOT);
  if (!nodeModules) throw new Error('cannot locate installed dependencies for tokenizer child processes');
  await symlink(nodeModules, path.join(artifactDir, 'node_modules'), 'dir');
});

afterAll(async () => {
  const allChildrenExited = !childLaunchFailed && children.every(child => child.directChild.state === 'exited');
  if (artifactDir && allChildrenExited) await cleanupTempDir(artifactDir);
});

async function importSdk(
  filename: string,
  format: Format,
  context: TestContext,
): Promise<void> {
  const assetFiles = JSON.stringify(Object.values(TOKENIZER_FILES));
  const source = format === 'esm' ? `
    import { createRequire } from 'node:module';
    const url = ${JSON.stringify(pathToFileURL(filename).href)};
    const sdk = await import(url);
    const localRequire = createRequire(url);
    const files = ${assetFiles};
    const assets = Object.keys(localRequire.cache).filter(candidate => {
      const normalized = candidate.replaceAll('\\\\', '/');
      return files.some(file => normalized.endsWith('/tokenizers/' + file));
    });
    console.log(JSON.stringify({ exportCount: Object.keys(sdk).length, assets }));
  ` : `
    const sdk = require(${JSON.stringify(filename)});
    const files = ${assetFiles};
    const assets = Object.keys(require.cache).filter(candidate => {
      const normalized = candidate.replaceAll('\\\\', '/');
      return files.some(file => normalized.endsWith('/tokenizers/' + file));
    });
    console.log(JSON.stringify({ exportCount: Object.keys(sdk).length, assets }));
  `;
  const args = format === 'esm' ? ['--input-type=module', '-e', source] : ['-e', source];
  const result = await runNode(args, context, artifacts());
  expectSuccess(result);
  const observation = JSON.parse(result.stdout) as { exportCount: number; assets: string[] };
  expect(observation.exportCount).toBeGreaterThan(0);
  expect(observation.assets).toEqual([]);
}

async function expectHelp(filename: string, context: TestContext): Promise<void> {
  const result = await runNode([filename, '--help'], context, artifacts());
  expectSuccess(result);
  expect(result.stdout, result.stderr).toContain('Usage:');
}

describe.sequential('tokenizer distribution demand loading', () => {
  let markIntactAssetsFinished: () => void;
  const intactAssetsFinished = new Promise<void>(resolve => {
    markIntactAssetsFinished = resolve;
  });

  describe.concurrent('intact distribution assets', () => {
    afterAll(() => {
      markIntactAssetsFinished();
    });
    for (const format of FORMATS) {
      for (const family of FAMILIES) {
        it(`${format} loads only ${family.family} after descriptor and meter creation`, async context => {
          const observation = await observeBridge(format, family.family, context);
          expect(observation.importedAssets).toEqual([]);
          expect(observation.initialAssets).toEqual([]);
          expect(observation.importedRuntimes).toEqual([]);
          expect(observation.initialRuntimes).toEqual([]);
          expect(observation.descriptor.method).toBe(family.method);
          expect(observation.descriptor.assetRevision).toBeTruthy();
          expectEstimated(observation, family.method);
          expectOnlyAsset(observation, family.family);
        });
      }

      it(`${format} keeps legacy unknown models free of all four tokenizer assets`, async context => {
        const observation = await observeBridge(format, 'unknown', context);
        expect(observation.importedAssets).toEqual([]);
        expect(observation.initialAssets).toEqual([]);
        expect(observation.importedRuntimes).toEqual([]);
        expect(observation.initialRuntimes).toEqual([]);
        expectEstimated(observation, 'legacy-cl100k');
        expect(observation.afterMeasureAssets).toEqual([]);
        expect(observation.afterRepeatAssets).toEqual([]);
        expect(observation.afterMeasureRuntimes).toEqual([]);
        expect(observation.afterRepeatRuntimes).toEqual([]);
      });
    }

    it('imports the real ESM SDK without loading tokenizer JSON', async context => {
      await importSdk(path.join(DIST, 'index.js'), 'esm', context);
    });

    it('imports the real CJS SDK without loading tokenizer JSON', async context => {
      await importSdk(path.join(DIST, 'index.cjs'), 'cjs', context);
    });

    it('runs the real CLI help without loading tokenizer assets', async context => {
      await expectHelp(path.join(DIST, 'cli.js'), context);
    });
  });

  describe.concurrent('private missing and malformed assets', () => {
    beforeAll(async () => {
      // Vitest may start a later concurrent suite before an earlier one has drained.
      // Do not damage the shared copy until every intact-asset child has exited.
      await intactAssetsFinished;
      await rm(path.join(artifacts(), 'tokenizers', TOKENIZER_FILES.deepseek));
      await writeFile(path.join(artifacts(), 'tokenizers', TOKENIZER_FILES.qwen), '{"added_tokens":');
    });

    it('does not break private SDK ESM import', async context => {
      await importSdk(path.join(artifacts(), 'index.js'), 'esm', context);
    });

    it('does not break private SDK CJS import', async context => {
      await importSdk(path.join(artifacts(), 'index.cjs'), 'cjs', context);
    });

    it('does not break private CLI help', async context => {
      await expectHelp(path.join(artifacts(), 'cli.js'), context);
    });

    for (const { family, prefix } of [
      { family: 'deepseek', prefix: 'deepseek_v41_text_estimate_unavailable' },
      { family: 'qwen', prefix: 'qwen_text_estimate_unavailable' },
    ] as const) {
      it(`returns stable unavailable for damaged ${family} assets`, async context => {
        const observation = await observeBridge('esm', family, context);
        expect(observation.importedAssets).toEqual([]);
        expect(observation.initialAssets).toEqual([]);
        expect(observation.importedRuntimes).toEqual([]);
        expect(observation.initialRuntimes).toEqual([]);
        expect(observation.result).toEqual({
          kind: 'unavailable', reason: `${prefix}:asset_initialization_failed`,
        });
        expect(observation.result).not.toHaveProperty('tokens');
        expect(observation.repeated).toEqual(observation.result);
        expect(observation.afterMeasureAssets).toEqual([]);
        expect(observation.afterRepeatAssets).toEqual([]);
        expect(observation.afterMeasureRuntimes).toEqual([]);
        expect(observation.afterRepeatRuntimes).toEqual([]);
      });
    }

    it('keeps an unselected family operational on the same damaged copy', async context => {
      const observation = await observeBridge('esm', 'glm', context);
      expect(observation.importedAssets).toEqual([]);
      expect(observation.initialAssets).toEqual([]);
      expect(observation.importedRuntimes).toEqual([]);
      expect(observation.initialRuntimes).toEqual([]);
      expectEstimated(observation, 'glm5.3-text');
      expectOnlyAsset(observation, 'glm');
    });
  });
});
