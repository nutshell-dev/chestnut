/**
 * @module L6.Assembly.ContractBridgeDispose
 * @layer L6 装配层
 *
 * phase 1808 Step B（MEMORY-CONTRACT-BRIDGE-DISPOSE-FAILURE-SILENT）：
 * Memory↔Contract bridge 缓存 ContractSystem 的 close 结果 typed outcome owner。
 *
 * phase 1807 后 per-claw ContractSystem 构造/缓存/close 收口装配层
 * （motion-addons），bridge 只缓存窄 reader capability。本模块承接 close 集合
 * 语义：`Promise.allSettled` 只负责并发收集，rejected 按 entries identity
 * （clawId）归因并保留原始 error 投影——不以静默 allSettled 伪造成功，
 * 清空/重试策略不混入本模块（close 幂等性由 ContractSystem._closed guard 保证）。
 */

import { formatErr } from '../foundation/node-utils/index.js';

/** 单个缓存 ContractSystem 的 close 失败证据。 */
export interface ContractBridgeDisposeFailure {
  /** 被关闭 ContractSystem 归属的 claw identity（缓存 key） */
  clawId: string;
  /** 原始 close rejection 的 formatErr 投影 */
  error: string;
}

export type ContractBridgeDisposeResult =
  | { kind: 'complete' }
  | { kind: 'partial_failure'; failures: readonly ContractBridgeDisposeFailure[] };

/** 可关闭资源的最小 capability（ContractSystem 结构子集）。 */
export interface ContractBridgeCloseable {
  // 最小结构消费，不导入 Contract 业务模型；真实 ContractCloseOutcome 自然兼容。
  close(): Promise<{ readonly failures: readonly string[] }>;
}

/**
 * 并发 close 全部缓存条目并返回 typed outcome：
 * fulfilled failures 与 rejected 原因都投影为 partial_failure；只有全部为空才 complete。
 * 失败归因按 entries 下标（cache identity），不依赖 Promise settle 顺序。
 */
export async function closeBridgeContractSystems(
  entries: readonly { clawId: string; cs: ContractBridgeCloseable }[],
): Promise<ContractBridgeDisposeResult> {
  // Defer every invocation so a synchronous throw cannot starve later owners.
  const settled = await Promise.allSettled(
    entries.map(e => Promise.resolve().then(() => e.cs.close())),
  );
  const failures: ContractBridgeDisposeFailure[] = settled.flatMap((r, i) => {
    const clawId = entries[i].clawId;
    if (r.status === 'rejected') return [{ clawId, error: formatErr(r.reason) }];
    return r.value.failures.map(error => ({ clawId, error }));
  });
  return failures.length > 0
    ? { kind: 'partial_failure', failures }
    : { kind: 'complete' };
}
