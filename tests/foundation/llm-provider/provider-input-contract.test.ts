import { describe, expect, it } from 'vitest';
import {
  createProviderFromInput,
} from '../../../src/foundation/llm-provider/provider-factory.js';
import {
  providerInputFromResolvedConfig,
  type ProviderInput,
} from '../../../src/foundation/llm-provider/provider-connection.js';
import { toProviderConfig } from '../../../src/foundation/llm-provider/config-adapter.js';
import { llmProviderConfigSchema } from '../../../src/foundation/llm-provider/llm-provider-config-schema.js';
import { sha256Hex } from '../../../src/foundation/node-utils/index.js';

const input: ProviderInput = {
  baseUrl: 'https://api.test.invalid/v1',
  model: 'model',
  protocol: 'openai',
  authentication: { kind: 'api_key', value: 'secret', identity: 'revision-a' },
};

describe('ProviderInput contract', () => {
  it('contains neither catalog/store/default projection nor orchestration state', () => {
    expect(Object.keys(input).sort()).toEqual([
      'authentication',
      'baseUrl',
      'model',
      'protocol',
    ]);
    expect(input).not.toHaveProperty('providerId');
    expect(input).not.toHaveProperty('defaults');
    expect(input).not.toHaveProperty('credentialStore');
    expect(input).not.toHaveProperty('catalogResolution');
    expect(input).not.toHaveProperty('recoveryState');
  });

  it('returns a secret-safe descriptor from value-only input', () => {
    const config = toProviderConfig(llmProviderConfigSchema.parse({
      provider_id: 'custom:anthropic',
      api_format: 'anthropic',
      auth_profile: 'api_key',
      api_key: 'secret',
      base_url: 'https://api.test.invalid/anthropic',
      model: 'model',
    }));
    const resolvedInput = providerInputFromResolvedConfig(config);
    const handle = createProviderFromInput(resolvedInput);

    expect(handle.provider).toMatchObject({ name: 'api.test.invalid', model: config.model });
    expect(handle.descriptor.providerId).toBe('api.test.invalid');
    expect(handle.descriptor.model).toBe(config.model);
    expect(JSON.stringify(handle.descriptor)).not.toContain('"secret"');
    expect(resolvedInput).not.toHaveProperty('catalogProvider');
    expect(resolvedInput).not.toHaveProperty('catalogResolution');
    expect(resolvedInput).not.toHaveProperty('defaults');
  });

  it('rebuilds equivalent descriptors from copies and separates recovery from key rotation', () => {
    const first = createProviderFromInput(input).descriptor;
    const copied = createProviderFromInput({ ...input, authentication: { ...input.authentication } }).descriptor;
    const rotated = createProviderFromInput({
      ...input,
      authentication: { ...input.authentication, value: 'next-secret', identity: 'revision-b' },
    }).descriptor;
    expect(copied).toEqual(first);
    expect(rotated.identity).toBe(first.identity);
    expect(rotated.stableIdentity).toBe(first.stableIdentity);
    expect(rotated.cacheKey).not.toBe(first.cacheKey);
    expect(JSON.stringify(rotated)).not.toContain('next-secret');
    // Explicit identity retains its existing cache-key shape and never uses the omitted-identity suffix.
    expect(first.cacheKey).not.toContain('credential-sha256');
  });

  it('separates omitted-identity API keys by a full SHA-256 credential fingerprint', () => {
    const omitted: ProviderInput = {
      baseUrl: 'https://api.test.invalid/v1',
      model: 'model',
      protocol: 'openai',
      authentication: { kind: 'api_key', value: 'credential-a' },
    };
    const first = createProviderFromInput(omitted).descriptor;
    const copied = createProviderFromInput({
      ...omitted,
      authentication: { ...omitted.authentication },
    }).descriptor;
    const rotated = createProviderFromInput({
      ...omitted,
      authentication: { kind: 'api_key', value: 'credential-b' },
    }).descriptor;

    expect(copied).toEqual(first);
    expect(rotated.cacheKey).not.toBe(first.cacheKey);
    expect(rotated.identity).toBe(first.identity);
    expect(rotated.legacyIdentity).toBe(first.legacyIdentity);
    expect(rotated.stableIdentity).toBe(first.stableIdentity);

    const suffix = ':credential-sha256:';
    expect(first.cacheKey).toContain(suffix);
    expect(rotated.cacheKey).toContain(suffix);
    expect(first.cacheKey.slice(first.cacheKey.lastIndexOf(suffix) + suffix.length))
      .toBe(sha256Hex('credential-a'));
    expect(rotated.cacheKey.slice(rotated.cacheKey.lastIndexOf(suffix) + suffix.length))
      .toBe(sha256Hex('credential-b'));
    expect(JSON.stringify(first)).not.toContain('credential-a');
    expect(JSON.stringify(rotated)).not.toContain('credential-b');
  });
});
