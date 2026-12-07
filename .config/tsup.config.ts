import { defineConfig } from 'tsup';
import { copyTokenizerAssets } from '../scripts/copy-tokenizer-assets.mjs';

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
