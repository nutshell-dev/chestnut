/** @module L1.LLMProvider.InputProjectionError */

export class CommonInputProjectionUnsupported extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'CommonInputProjectionUnsupported';
  }
}

export function unsupported(reason: string): never {
  throw new CommonInputProjectionUnsupported(reason);
}
