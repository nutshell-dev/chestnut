import type { SnapshotCommitter, SnapshotCommitResult } from '../../../../src/foundation/snapshot/index.js';

type AssertNever<T extends never> = T;

// @verifies Snapshot-COMMIT-PORT
export type ExactSnapshotCommitterKeys = AssertNever<
  Exclude<keyof SnapshotCommitter, 'commit'>
>;

export function useCommitter(committer: SnapshotCommitter): Promise<SnapshotCommitResult> {
  // @ts-expect-error SnapshotCommitter must not expose init
  committer.init();
  // @ts-expect-error SnapshotCommitter must not expose maintain
  committer.maintain();
  // @ts-expect-error SnapshotCommitter must not expose refreshIgnoreRules
  committer.refreshIgnoreRules([]);
  return committer.commit('msg');
}
