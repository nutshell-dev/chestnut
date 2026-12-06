import { describe, expect, it } from 'vitest';
import {
  createProviderFromInput,
  createProviderInputFactory,
} from '../../../src/foundation/llm-provider/provider-factory.js';
import type { InputArtifactOwner } from '../../../src/foundation/llm-provider/input-artifact.js';
import type { PiAiCredentialStore } from '../../../src/foundation/llm-provider/pi-ai-credentials.js';
import type { ProviderInput } from '../../../src/foundation/llm-provider/provider-connection.js';

const input: ProviderInput = {
  baseUrl: 'https://api.test.invalid/v1',
  model: 'test-model',
  protocol: 'openai',
  authentication: { kind: 'api_key', value: 'secret', identity: 'revision-a' },
};

function credentialStore(): PiAiCredentialStore {
  return {
    async read() { return undefined; },
    async list() { return []; },
    async modify() { throw new Error('owner injection test does not write credentials'); },
    async delete() { throw new Error('owner injection test does not delete credentials'); },
  };
}

const artifactOwner: InputArtifactOwner = {
  capture: () => ({ status: 'unavailable', reason: 'owner injection test does not capture' }),
};

describe('owner-bound provider factory', () => {
  it('binds each resource-owner capability exactly once when composing the factory', () => {
    let credentialReads = 0;
    let artifactReads = 0;
    const factory = createProviderInputFactory({
      get credentialStore() {
        credentialReads += 1;
        return credentialStore();
      },
      get inputArtifactOwner() {
        artifactReads += 1;
        return artifactOwner;
      },
    });

    expect(credentialReads).toBe(1);
    expect(artifactReads).toBe(1);
    const handle = factory.create(input);
    expect(credentialReads).toBe(1);
    expect(artifactReads).toBe(1);
    expect(handle.provider).toMatchObject({ name: 'api.test.invalid', model: 'test-model' });
  });

  it('keeps the owner-bound handle on the public input/descriptor contract', () => {
    const ownerHandle = createProviderInputFactory({
      credentialStore: credentialStore(),
      inputArtifactOwner: artifactOwner,
    }).create(input);
    const publicHandle = createProviderFromInput(input);

    expect(ownerHandle.descriptor).toEqual(publicHandle.descriptor);
    expect(ownerHandle.provider.name).toBe(publicHandle.provider.name);
    expect(ownerHandle.provider.model).toBe(publicHandle.provider.model);
    expect(JSON.stringify(ownerHandle.descriptor)).not.toContain('"secret"');
    expect(ownerHandle.descriptor).not.toHaveProperty('credentialStore');
    expect(ownerHandle.descriptor).not.toHaveProperty('inputArtifactOwner');
  });
});
