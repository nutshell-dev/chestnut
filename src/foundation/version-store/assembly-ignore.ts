/** Fixed owner metadata excluded by Assembly from automatic snapshots. */
export const VERSION_STORE_SNAPSHOT_IGNORE: readonly string[] = [
  '.git/',
  '.version-store-repository.json',
  '.version-store-init.lock',
];
