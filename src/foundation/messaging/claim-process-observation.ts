import {
  decodeProcessRef as defaultDecodeProcessRef,
  inspectProcessRef as defaultInspectProcessRef,
} from '../process-exec/index.js';
import type { ProcessRefDecode, ProcessRefObservation } from '../process-exec/index.js';

export interface ClaimProcessObserver {
  readonly decodeProcessRef?: typeof defaultDecodeProcessRef;
  readonly inspectProcessRef?: typeof defaultInspectProcessRef;
}

export type ClaimProcessFacts = {
  decoded: ProcessRefDecode;
  observed?: ProcessRefObservation;
};

/** Adapt a legacy claim to the L1 decoder/observer without making a recovery decision. */
export function observeLegacyClaim(
  pid: number,
  startTime?: string,
  observer?: ClaimProcessObserver,
): ClaimProcessFacts {
  const decode = observer?.decodeProcessRef ?? defaultDecodeProcessRef;
  const inspect = observer?.inspectProcessRef ?? defaultInspectProcessRef;
  const decoded = decode({
    version: 0,
    pid,
    ...(startTime !== undefined && { startTime }),
  });
  return decoded.kind === 'decoded'
    ? { decoded, observed: inspect(decoded.value) }
    : { decoded };
}
