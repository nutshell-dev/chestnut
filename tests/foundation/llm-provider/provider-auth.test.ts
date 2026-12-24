import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as PiAi from '@earendil-works/pi-ai';
import { llmProviderCredentialRuntime } from '../../../src/foundation/llm-provider/index.js';
import { loadPiAiRuntime } from '../../../src/foundation/llm-provider/pi-ai-runtime.js';
import type { PiAiCredentialBackend } from '../../../src/foundation/llm-provider/pi-ai-credentials.js';

const {
  listProviderLoginTypes,
  loginProvider,
  logoutProvider,
  ProviderAuthError,
} = llmProviderCredentialRuntime;

function fakeProvider(auth: Partial<PiAi.ProviderAuth> = {}): PiAi.Provider {
  return {
    id: 'test-provider',
    name: 'Test Provider',
    auth,
  } as unknown as PiAi.Provider;
}

function fakeBackend(): PiAiCredentialBackend {
  return {
    read: vi.fn().mockResolvedValue(undefined),
    modify: vi.fn(),
  };
}

async function mockRuntime(provider: PiAi.Provider): Promise<{
  models: PiAi.MutableModels;
  createModels: ReturnType<typeof vi.spyOn>;
}> {
  const runtime = await loadPiAiRuntime();
  vi.spyOn(runtime, 'builtinProviders').mockReturnValue([provider]);
  const models = {
    setProvider: vi.fn(),
    login: vi.fn().mockResolvedValue({ type: 'api_key', key: 'secret' }),
    logout: vi.fn().mockResolvedValue(undefined),
  } as unknown as PiAi.MutableModels;
  const createModels = vi.spyOn(runtime, 'createModels').mockReturnValue(models);
  return { models, createModels };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider auth catalog and typed errors', () => {
  it('lists only interactive OAuth and api_key login methods', async () => {
    const interactive = fakeProvider({
      oauth: {} as PiAi.OAuthAuth,
      apiKey: { login: vi.fn() } as unknown as PiAi.ApiKeyAuth,
    });
    await mockRuntime(interactive);
    await expect(listProviderLoginTypes('test-provider')).resolves.toEqual(['oauth', 'api_key']);
    vi.restoreAllMocks();

    const ambientOnly = fakeProvider({ apiKey: {} as PiAi.ApiKeyAuth });
    await mockRuntime(ambientOnly);
    await expect(listProviderLoginTypes('test-provider')).resolves.toEqual([]);
  });

  it('rejects unknown providers with a neutral typed error', async () => {
    await mockRuntime(fakeProvider());
    await expect(listProviderLoginTypes('missing-provider')).rejects.toMatchObject({
      name: 'ProviderAuthError',
      code: 'unknown_provider',
      providerId: 'missing-provider',
      message: 'Unknown pi-ai provider "missing-provider" (not in builtin catalog)',
    });
  });

  it.each([
    {
      type: 'oauth' as const,
      auth: { apiKey: { login: vi.fn() } } as unknown as PiAi.ProviderAuth,
      message: 'Provider "test-provider" has no OAuth login (api_key only)',
    },
    {
      type: 'api_key' as const,
      auth: { apiKey: {} } as PiAi.ProviderAuth,
      message: 'Provider "test-provider" has no interactive api_key login ' +
        '(ambient-only: configure environment per its auth hint instead)',
    },
  ])('rejects unsupported $type login before creating Models', async ({ type, auth, message }) => {
    const { createModels } = await mockRuntime(fakeProvider(auth));
    const promise = loginProvider({
      providerId: 'test-provider',
      type,
      backend: fakeBackend(),
      interaction: { prompt: vi.fn(), notify: vi.fn() },
    });
    await expect(promise).rejects.toBeInstanceOf(ProviderAuthError);
    await expect(promise).rejects.toMatchObject({ code: 'unsupported_login_type', message });
    expect(createModels).not.toHaveBeenCalled();
  });
});

describe('provider auth SDK adaptation', () => {
  it('orchestrates login and projects every prompt/notice to neutral contracts', async () => {
    const provider = fakeProvider({ oauth: {} as PiAi.OAuthAuth });
    const { models, createModels } = await mockRuntime(provider);
    const backend = fakeBackend();
    const prompt = vi.fn().mockResolvedValue('answer');
    const notify = vi.fn();

    await expect(loginProvider({
      providerId: 'test-provider',
      type: 'oauth',
      backend,
      interaction: { prompt, notify },
    })).resolves.toEqual({ providerName: 'Test Provider' });

    expect(createModels).toHaveBeenCalledWith({
      credentials: expect.objectContaining({
        read: expect.any(Function),
        modify: expect.any(Function),
        delete: expect.any(Function),
      }),
    });
    expect(models.setProvider).toHaveBeenCalledWith(provider);
    expect(models.login).toHaveBeenCalledWith('test-provider', 'oauth', expect.any(Object));
    const interaction = vi.mocked(models.login).mock.calls[0]?.[2];
    if (!interaction) throw new Error('expected SDK auth interaction');

    await interaction.prompt({ type: 'secret', message: 'Secret', placeholder: 'hidden' });
    await interaction.prompt({
      type: 'select',
      message: 'Choose',
      options: [{ id: 'one', label: 'One', description: 'First' }],
    });
    await interaction.prompt({ type: 'manual_code', message: 'Code', placeholder: 'abc' });
    await interaction.prompt({ type: 'text', message: 'Text', placeholder: 'value' });

    expect(prompt).toHaveBeenNthCalledWith(1, { type: 'secret', message: 'Secret' });
    expect(prompt).toHaveBeenNthCalledWith(2, {
      type: 'select',
      message: 'Choose',
      options: [{ id: 'one', label: 'One', description: 'First' }],
    });
    expect(prompt).toHaveBeenNthCalledWith(3, {
      type: 'manual_code', message: 'Code', placeholder: 'abc',
    });
    expect(prompt).toHaveBeenNthCalledWith(4, {
      type: 'text', message: 'Text', placeholder: 'value',
    });

    interaction.notify({ type: 'auth_url', url: 'https://auth.invalid', instructions: 'Open it' });
    interaction.notify({
      type: 'device_code',
      userCode: 'ABCD',
      verificationUri: 'https://device.invalid',
      intervalSeconds: 1,
      expiresInSeconds: 30,
    });
    interaction.notify({
      type: 'info', message: 'Info', links: [{ label: 'Docs', url: 'https://docs.invalid' }],
    });
    interaction.notify({ type: 'progress', message: 'Working' });

    expect(notify.mock.calls).toEqual([
      [{ type: 'auth_url', url: 'https://auth.invalid', instructions: 'Open it' }],
      [{
        type: 'device_code',
        userCode: 'ABCD',
        verificationUri: 'https://device.invalid',
        expiresInSeconds: 30,
      }],
      [{ type: 'info', message: 'Info', links: [{ label: 'Docs', url: 'https://docs.invalid' }] }],
      [{ type: 'progress', message: 'Working' }],
    ]);
  });

  it('orchestrates logout and returns the neutral provider display name', async () => {
    const provider = fakeProvider();
    const { models } = await mockRuntime(provider);
    await expect(logoutProvider({
      providerId: 'test-provider',
      backend: fakeBackend(),
    })).resolves.toEqual({ providerName: 'Test Provider' });
    expect(models.setProvider).toHaveBeenCalledWith(provider);
    expect(models.logout).toHaveBeenCalledWith('test-provider');
  });
});
