import { cp, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const SOURCE_URL = new URL('../src/foundation/llm-provider/tokenizers/', import.meta.url);
const SOURCE = fileURLToPath(SOURCE_URL);
const DESTINATION = fileURLToPath(new URL('../dist/tokenizers/', import.meta.url));
const REQUIRED_FILES = [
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

async function requireSourceFile(filename) {
  const source = new URL(filename, SOURCE_URL);
  const metadata = await stat(source);
  if (!metadata.isFile()) throw new Error(`Tokenizer release input is not a file: ${source}`);
}

/** Copy the complete, source-owned tokenizer release directory after a library build. */
export async function copyTokenizerAssets() {
  await Promise.all(REQUIRED_FILES.map(requireSourceFile));
  await cp(SOURCE, DESTINATION, { recursive: true, force: true });
}
