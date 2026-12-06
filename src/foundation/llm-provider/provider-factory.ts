import type { AuditSink, ProviderConfig } from './types.js';
import { PiAiAdapter, type PiAiAdapterOptions } from './pi-ai-adapter.js';
import type { PiAiCredentialStore } from './pi-ai-credentials.js';
import type { InputArtifactOwner } from './input-artifact.js';
import { LLMError } from './errors.js';
import type { LLMProvider } from './types.js';
import {
  describeProviderInput,
  resolveInternalConnection,
  toInternalProviderConfig,
  type ProviderConnection,
  type ProviderFactory,
  type ProviderHandle,
  type ProviderInput,
} from './provider-connection.js';

/** Public factory options: only dependencies that cross the L1 construction boundary. */
export interface ProviderInputFactoryOptions {
  /** Assembly-owned audit dependency; never part of input identity. */
  auditLog?: AuditSink;
}

/**
 * Resource-owner capabilities bound once at composition. They are adapter
 * implementation details, never members of the public factory options or input.
 */
export interface ProviderFactoryCapabilities {
  readonly credentialStore?: PiAiCredentialStore;
  readonly inputArtifactOwner?: InputArtifactOwner;
}

/** @deprecated @internal Legacy name for the L1 connection bridge. */
export type ProviderConnectionFactoryOptions = ProviderInputFactoryOptions;

/** Validate legacy configuration without changing its historical error surface. */
function validateProviderConfig(config: ProviderConfig): void {
  const profile = config.authProfile ?? 'api_key';
  if (profile === 'api_key' && !config.apiKey?.trim()) {
    throw new LLMError(
      `ProviderConfig.apiKey is required (provider="${config.name || 'unknown'}")`,
      { provider: config.name, field: 'apiKey' },
    );
  }
  if (!config.model?.trim()) {
    throw new LLMError(
      `ProviderConfig.model is required (provider="${config.name || 'unknown'}")`,
      { provider: config.name, field: 'model' },
    );
  }
  if (!config.apiFormat && !config.piAiProvider) {
    throw new LLMError(
      `ProviderConfig.apiFormat is required (provider="${config.name || 'unknown'}")`,
      { provider: config.name, field: 'apiFormat' },
    );
  }
}

function withFactoryAudit(config: ProviderConfig, auditLog: AuditSink | undefined): ProviderConfig {
  if (!auditLog || config.auditLog === auditLog) return config;
  const projected = { ...config, auditLog };
  if (config.catalogResolution !== undefined) {
    Object.defineProperty(projected, 'catalogResolution', {
      value: config.catalogResolution,
      enumerable: false,
      writable: false,
      configurable: false,
    });
  }
  return projected;
}

function adapterOptionsFor(
  connection: ProviderConnection,
  capabilities: ProviderFactoryCapabilities,
): PiAiAdapterOptions {
  const { credentialStore, inputArtifactOwner } = capabilities;
  return {
    ...(credentialStore !== undefined ? { credentialStore } : {}),
    ...(inputArtifactOwner !== undefined ? { inputArtifactOwner } : {}),
    ...(connection.authentication.kind === 'capability'
      ? { authentication: connection.authentication }
      : {}),
  };
}

function createProviderFromConnectionWithCapabilities(
  connection: ProviderConnection,
  capabilities: ProviderFactoryCapabilities,
  options: ProviderInputFactoryOptions | undefined,
): LLMProvider {
  if (!connection.model.trim()) {
    throw new LLMError(
      `ProviderConnection.model is required (provider="${connection.providerId || 'unknown'}")`,
      { provider: connection.providerId, field: 'model' },
    );
  }
  if (!connection.apiFormat.trim()) {
    throw new LLMError(
      `ProviderConnection.apiFormat is required (provider="${connection.providerId || 'unknown'}")`,
      { provider: connection.providerId, field: 'apiFormat' },
    );
  }
  if (connection.authentication.kind === 'api_key' && !connection.authentication.value.trim()) {
    throw new LLMError(
      `ProviderConnection.authentication.value is required (provider="${connection.providerId || 'unknown'}")`,
      { provider: connection.providerId, field: 'authentication' },
    );
  }
  const config = withFactoryAudit(toInternalProviderConfig(connection), options?.auditLog);
  return new PiAiAdapter(config, adapterOptionsFor(connection, capabilities));
}

/**
 * Create a provider from the neutral connection contract. A connection produced
 * by the L1 setup resolver retains its private catalog projection; plain
 * external connections use the single explicit conversion below.
 */
export function createProviderFromConnection(
  connection: ProviderConnection,
  options?: ProviderInputFactoryOptions,
): LLMProvider {
  return createProviderFromConnectionWithCapabilities(connection, {}, options);
}

function createProviderHandle(
  input: ProviderInput,
  capabilities: ProviderFactoryCapabilities,
  options: ProviderInputFactoryOptions | undefined,
): ProviderHandle {
  const connection = resolveInternalConnection(input);
  return {
    provider: createProviderFromConnectionWithCapabilities(connection, capabilities, options),
    descriptor: describeProviderInput(input),
  };
}

/** Create an adapter and its opaque, secret-safe descriptor from public input. */
export function createProviderFromInput(
  input: ProviderInput,
  options?: ProviderInputFactoryOptions,
): ProviderHandle {
  return createProviderHandle(input, {}, options);
}

/**
 * @internal Bind resource-owner capabilities once and expose the neutral
 * ProviderFactory. Re-exported only through the credential-runtime capability.
 */
export function createProviderInputFactory(
  capabilities: ProviderFactoryCapabilities,
  options?: ProviderInputFactoryOptions,
): ProviderFactory {
  const { credentialStore, inputArtifactOwner } = capabilities;
  const boundCapabilities: ProviderFactoryCapabilities = {
    ...(credentialStore !== undefined ? { credentialStore } : {}),
    ...(inputArtifactOwner !== undefined ? { inputArtifactOwner } : {}),
  };
  return {
    create: input => createProviderHandle(input, boundCapabilities, options),
  };
}

/** @deprecated Legacy L1 bridge. L2 and ordinary callers must use ProviderFactory. */
export function createLLMProvider(config: ProviderConfig, options?: PiAiAdapterOptions): LLMProvider {
  validateProviderConfig(config);
  return new PiAiAdapter(config, options);
}
