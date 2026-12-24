/**
 * Provider-neutral login/logout protocol owned by L1 LLMProvider.
 *
 * The pi-ai runtime, provider catalog and AuthInteraction stay inside this
 * module. Callers receive only neutral prompts/notices and typed boundary
 * errors; credential persistence remains bound to the supplied backend.
 */
import type * as PiAi from '@earendil-works/pi-ai';
import { loadPiAiRuntime } from './pi-ai-runtime.js';
import type { PiAiRuntime } from './pi-ai-runtime.js';
import { createPiAiCredentialStore, type PiAiCredentialBackend } from './pi-ai-credentials.js';

export type ProviderLoginType = 'oauth' | 'api_key';

export interface ProviderAuthSelectOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export type ProviderAuthPrompt =
  | { readonly type: 'secret'; readonly message: string }
  | {
      readonly type: 'select';
      readonly message: string;
      readonly options: readonly ProviderAuthSelectOption[];
    }
  | { readonly type: 'manual_code'; readonly message: string; readonly placeholder?: string }
  | { readonly type: 'text'; readonly message: string; readonly placeholder?: string };

export type ProviderAuthNotice =
  | { readonly type: 'auth_url'; readonly url: string; readonly instructions?: string }
  | {
      readonly type: 'device_code';
      readonly userCode: string;
      readonly verificationUri: string;
      readonly expiresInSeconds?: number;
    }
  | {
      readonly type: 'info';
      readonly message: string;
      readonly links?: readonly { readonly label?: string; readonly url: string }[];
    }
  | { readonly type: 'progress'; readonly message: string };

export interface ProviderAuthInteraction {
  prompt(prompt: ProviderAuthPrompt): Promise<string>;
  notify(notice: ProviderAuthNotice): void;
}

export type ProviderAuthErrorCode = 'unknown_provider' | 'unsupported_login_type';

export class ProviderAuthError extends Error {
  readonly code: ProviderAuthErrorCode;
  readonly providerId: string;

  constructor(code: ProviderAuthErrorCode, providerId: string, message: string) {
    super(message);
    this.name = 'ProviderAuthError';
    this.code = code;
    this.providerId = providerId;
  }
}

function requireProvider(runtime: PiAiRuntime, providerId: string): PiAi.Provider {
  const provider = runtime.builtinProviders().find((candidate) => candidate.id === providerId);
  if (!provider) {
    throw new ProviderAuthError(
      'unknown_provider',
      providerId,
      `Unknown pi-ai provider "${providerId}" (not in builtin catalog)`,
    );
  }
  return provider;
}

function requireLoginType(provider: PiAi.Provider, type: ProviderLoginType): void {
  if (type === 'oauth' && !provider.auth.oauth) {
    throw new ProviderAuthError(
      'unsupported_login_type',
      provider.id,
      `Provider "${provider.id}" has no OAuth login (api_key only)`,
    );
  }
  if (type === 'api_key' && !provider.auth.apiKey?.login) {
    throw new ProviderAuthError(
      'unsupported_login_type',
      provider.id,
      `Provider "${provider.id}" has no interactive api_key login ` +
        '(ambient-only: configure environment per its auth hint instead)',
    );
  }
}

function projectPrompt(prompt: PiAi.AuthPrompt): ProviderAuthPrompt {
  switch (prompt.type) {
    case 'secret':
      return { type: 'secret', message: prompt.message };
    case 'select':
      return {
        type: 'select',
        message: prompt.message,
        options: prompt.options.map((option) => ({ ...option })),
      };
    case 'manual_code':
    case 'text':
      return { type: prompt.type, message: prompt.message, placeholder: prompt.placeholder };
  }
}

function projectNotice(notice: PiAi.AuthEvent): ProviderAuthNotice {
  switch (notice.type) {
    case 'auth_url':
      return { type: 'auth_url', url: notice.url, instructions: notice.instructions };
    case 'device_code':
      return {
        type: 'device_code',
        userCode: notice.userCode,
        verificationUri: notice.verificationUri,
        expiresInSeconds: notice.expiresInSeconds,
      };
    case 'info':
      return {
        type: 'info',
        message: notice.message,
        links: notice.links?.map((link) => ({ ...link })),
      };
    case 'progress':
      return { type: 'progress', message: notice.message };
  }
}

function adaptInteraction(interaction: ProviderAuthInteraction): PiAi.AuthInteraction {
  return {
    prompt: async (prompt) => interaction.prompt(projectPrompt(prompt)),
    notify: (notice) => interaction.notify(projectNotice(notice)),
  };
}

/** Resolve the interactive login types exposed by a builtin provider. */
export async function listProviderLoginTypes(providerId: string): Promise<ProviderLoginType[]> {
  const provider = requireProvider(await loadPiAiRuntime(), providerId);
  const types: ProviderLoginType[] = [];
  if (provider.auth.oauth) types.push('oauth');
  if (provider.auth.apiKey?.login) types.push('api_key');
  return types;
}

export async function loginProvider(input: {
  readonly providerId: string;
  readonly type: ProviderLoginType;
  readonly backend: PiAiCredentialBackend;
  readonly interaction: ProviderAuthInteraction;
}): Promise<{ readonly providerName: string }> {
  const runtime = await loadPiAiRuntime();
  const provider = requireProvider(runtime, input.providerId);
  requireLoginType(provider, input.type);
  const models = runtime.createModels({
    credentials: createPiAiCredentialStore(input.backend),
  });
  models.setProvider(provider);
  await models.login(input.providerId, input.type, adaptInteraction(input.interaction));
  return { providerName: provider.name };
}

export async function logoutProvider(input: {
  readonly providerId: string;
  readonly backend: PiAiCredentialBackend;
}): Promise<{ readonly providerName: string }> {
  const runtime = await loadPiAiRuntime();
  const provider = requireProvider(runtime, input.providerId);
  const models = runtime.createModels({
    credentials: createPiAiCredentialStore(input.backend),
  });
  models.setProvider(provider);
  await models.logout(input.providerId);
  return { providerName: provider.name };
}
