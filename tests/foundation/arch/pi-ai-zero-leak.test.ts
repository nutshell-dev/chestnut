import { describe, expect, it } from 'vitest';
import { readSource, sourceFiles } from './llm-provider-capability-surface-helpers.js';

const SDK_SPECIFIER = '@earendil-works/pi-ai';
const PROVIDER_PREFIX = 'src/foundation/llm-provider/';
const CREDENTIAL_RUNTIME = 'src/foundation/llm-provider/capabilities/credential-runtime.ts';
const FORBIDDEN_EXPORTS = ['loadPiAiRuntime', 'PiAiRuntime', 'LLMProviderRuntimeCapability'] as const;

describe('Phase 2401: pi-ai is owned exclusively by L1 LLMProvider', () => {
  it('rejects runtime and type-only SDK references outside the provider owner', () => {
    const leaks = sourceFiles()
      .filter((file) => !file.startsWith(PROVIDER_PREFIX))
      .filter((file) => readSource(file).includes(SDK_SPECIFIER));
    expect(leaks).toEqual([]);
  });

  it.each(FORBIDDEN_EXPORTS)('does not export %s from the credential runtime façade', (name) => {
    const source = readSource(CREDENTIAL_RUNTIME);
    const exportPattern = new RegExp(
      `\\bexport\\s+(?:type\\s+)?(?:\\{[^}]*\\b${name}\\b[^}]*\\}|` +
      `(?:interface|type|class|function|const|let|var)\\s+${name}\\b)`,
      'm',
    );
    expect(source).not.toMatch(exportPattern);
  });
});
