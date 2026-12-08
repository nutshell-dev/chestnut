/** VersionStore private Git identity; never exported through index.ts. */
export const VERSION_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'chestnut',
  GIT_AUTHOR_EMAIL: 'chestnut@local',
  GIT_COMMITTER_NAME: 'chestnut',
  GIT_COMMITTER_EMAIL: 'chestnut@local',
} as const;

/** Apply at execution; stored config is not a lasting durability guarantee. */
export const VERSION_GIT_SYNC_ARGS = [
  '-c', 'core.fsync=all', '-c', 'core.fsyncMethod=fsync',
] as const;
