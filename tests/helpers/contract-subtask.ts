/**
 * Test-only lifecycle helpers. Submission must use the real ContractSystem owner;
 * only archive/resource tests may reuse its resource-only VerificationContext.
 */
import type { ContractId, SubtaskId, VerificationResult } from '../../src/core/contract/types.js';
import type { ContractSystem } from '../../src/core/contract/manager.js';
import type { VerificationContext } from '../../src/core/contract/verification.js';

type Internals = {
  _verificationCtx(signal?: AbortSignal): VerificationContext;
  submitSubtaskInternal(params: {
    contractId: ContractId;
    subtaskId: SubtaskId;
    evidence: string;
    artifacts?: string[];
  }): Promise<VerificationResult>;
};

export async function completeSubtask(
  manager: ContractSystem,
  params: {
    contractId: ContractId;
    subtaskId: SubtaskId;
    evidence: string;
    artifacts?: string[];
  },
): Promise<VerificationResult> {
  return (manager as unknown as Internals).submitSubtaskInternal(params);
}

export function createManagerVerificationContext(
  manager: ContractSystem,
  signal?: AbortSignal,
): VerificationContext {
  return (manager as unknown as Internals)._verificationCtx(signal);
}
