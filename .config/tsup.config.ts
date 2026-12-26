import { cp, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'tsup';

const TOKENIZER_SOURCE_URL = new URL('../src/foundation/llm-provider/tokenizers/', import.meta.url);
const TOKENIZER_SOURCE = fileURLToPath(TOKENIZER_SOURCE_URL);
const TOKENIZER_DESTINATION = fileURLToPath(new URL('../dist/tokenizers/', import.meta.url));
const REQUIRED_TOKENIZER_FILES = [
  'deepseek-v41.tokenizer.json',
  'qwen3.8.tokenizer.json',
  'glm53.tokenizer.json',
  'kimi-k3.tiktoken.json',
  'provenance.json',
  'qwen3.8.provenance.json',
  'glm53.provenance.json',
  'kimi-k3.provenance.json',
  'LICENSE.deepseek',
  'LICENSE.qwen3.8',
  'LICENSE.glm53',
  'LICENSE.kimi-k3',
  'README.md',
];

async function copyTokenizerAssets(): Promise<void> {
  await Promise.all(
    REQUIRED_TOKENIZER_FILES.map(async (filename) => {
      const source = new URL(filename, TOKENIZER_SOURCE_URL);
      const metadata = await stat(source);
      if (!metadata.isFile()) throw new Error(`Tokenizer release input is not a file: ${source}`);
    }),
  );
  await cp(TOKENIZER_SOURCE, TOKENIZER_DESTINATION, { recursive: true, force: true });
}

export default defineConfig([
  // Library build
  {
    entry: { index: 'src/index.ts' },
    format: ['esm', 'cjs'],
    dts: true,
    sourcemap: true,
    clean: true,
    splitting: false,
    target: 'node18',
    onSuccess: async () => { await copyTokenizerAssets(); },
  },
  // CLI build
  {
    entry: {
      cli: 'src/cli/index.ts',
      'daemon-entry': 'src/daemon/daemon-entry.ts',
      'watchdog-entry': 'src/watchdog/watchdog-entry.ts',
    },
    format: ['esm'],
    banner: {
      js: '#!/usr/bin/env node',
    },
    sourcemap: true,
    minify: false,
    target: 'node18',
  },
]);
