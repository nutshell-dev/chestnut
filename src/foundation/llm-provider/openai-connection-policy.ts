/** OpenAI-compatible setup protocol selection owned by LLMProvider. */
import { catalogModelKnown } from './catalog-strategy.js';

export type OpenAIProviderId = 'openai' | 'xai';
export type OpenAIProtocol = 'openai' | 'openai-responses';

export interface OpenAIProtocolSelection {
  readonly providerId: string;
  readonly apiFormat: OpenAIProtocol;
}

export interface OpenAISetupSelection extends OpenAIProtocolSelection {
  readonly baseUrl: string;
}

/** Legacy-compatible directory rule; historical document migration also uses this rule. */
export function resolveOpenAICompatibleProtocol(
  providerId: OpenAIProviderId,
  model: string,
): OpenAIProtocolSelection {
  if (catalogModelKnown(providerId, model)) {
    return { providerId, apiFormat: 'openai-responses' };
  }
  return {
    providerId: providerId === 'openai' ? 'custom:openai' : 'custom:grok',
    apiFormat: 'openai',
  };
}

function isOfficialOpenAIAPI(baseUrl: string): boolean {
  const url = URL.parse(baseUrl);
  return url !== null
    && url.origin === 'https://api.openai.com'
    && (url.pathname === '/v1' || url.pathname === '/v1/')
    && !url.username && !url.password && !url.search && !url.hash;
}

/** Resolve the identity, protocol and effective endpoint for a normal setup draft. */
export function resolveOpenAICompatibleSetup(input: Readonly<{
  providerId: OpenAIProviderId;
  model: string;
  baseUrl: string;
}>): OpenAISetupSelection {
  const selection = resolveOpenAICompatibleProtocol(input.providerId, input.model);
  return {
    ...selection,
    ...(input.providerId === 'openai' && isOfficialOpenAIAPI(input.baseUrl)
      && { apiFormat: 'openai-responses' as const }),
    baseUrl: input.baseUrl,
  };
}
