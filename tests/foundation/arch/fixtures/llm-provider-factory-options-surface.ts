import { llmProviderCall } from '../../../../src/foundation/llm-provider/index.js';

type CallCapability = llmProviderCall.LLMProviderCallCapability;
type Input = llmProviderCall.ProviderInput;

export function acceptedAndRejectedProviderFactorySurface(
  input: Input,
  capability: CallCapability,
): void {
  void llmProviderCall.createProviderFromInput(input);
  void llmProviderCall.createProviderFromInput(input, {});
  void capability.call;
  void capability.stream;

  // @ts-expect-error public factory options never accept adapter credentialStore
  void llmProviderCall.createProviderFromInput(input, { credentialStore: {} });
  // @ts-expect-error public factory options never accept adapter inputArtifactOwner
  void llmProviderCall.createProviderFromInput(input, { inputArtifactOwner: {} });
  // @ts-expect-error call capability exposes only call and stream
  void capability.credentialStore;
  // @ts-expect-error call capability exposes only call and stream
  void capability.config;
}
