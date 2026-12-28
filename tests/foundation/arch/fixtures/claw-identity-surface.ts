import * as ClawIdentity from '../../../../src/foundation/claw-identity/index.js';
import type { ClawId, ChestnutRoot } from '../../../../src/foundation/claw-identity/index.js';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

// @verifies ClawIdentity-ID
const plainString: string = 'claw-alpha';
// @ts-expect-error plain string must not be assignable to ClawId
export const invalidClawIdAssign: ClawId = plainString;
const brandedId: ClawId = ClawIdentity.makeClawId('claw-alpha');
export const clawIdAsString: string = brandedId;
export const clawIdInTemplate: string = `claws/${brandedId}`;

// @verifies ClawIdentity-NAMES
export type ExactClawNames = [
  Assert<Equal<typeof ClawIdentity.CLAW_SPEC_FILE, 'AGENTS.md'>>,
  Assert<Equal<typeof ClawIdentity.CLAW_MEMORY_FILE, 'MEMORY.md'>>,
  Assert<Equal<typeof ClawIdentity.CLAW_IDENTITY_FILE, 'IDENTITY.md'>>,
  Assert<Equal<typeof ClawIdentity.CLAW_SOUL_FILE, 'SOUL.md'>>,
  Assert<Equal<typeof ClawIdentity.CLAW_USER_FILE, 'USER.md'>>,
  Assert<Equal<typeof ClawIdentity.CLAW_AUTH_POLICY_FILE, 'AUTH_POLICY.md'>>,
  Assert<Equal<typeof ClawIdentity.CLAW_HEARTBEAT_FILE, 'HEARTBEAT.md'>>,
  Assert<Equal<typeof ClawIdentity.CLAWSPACE_DIR, 'clawspace'>>,
  Assert<Equal<typeof ClawIdentity.TASKS_SYNC_DIR, 'tasks/sync'>>,
];

// @verifies ClawIdentity-ENTRY
export type ClawIdentityPublicSurface = {
  clawId: ClawId;
  chestnutRoot: ChestnutRoot;
  makeClawId: typeof ClawIdentity.makeClawId;
  makeChestnutRoot: typeof ClawIdentity.makeChestnutRoot;
  resolveChestnutRoot: typeof ClawIdentity.resolveChestnutRoot;
  resolveChestnutRootFromHost: typeof ClawIdentity.resolveChestnutRootFromHost;
  resolveNamedSubrootDir: typeof ClawIdentity.resolveNamedSubrootDir;
  resolveClawDir: typeof ClawIdentity.resolveClawDir;
  resolveClawConfigPath: typeof ClawIdentity.resolveClawConfigPath;
  getRelativeClawDir: typeof ClawIdentity.getRelativeClawDir;
  configYamlFile: typeof ClawIdentity.CONFIG_YAML_FILE;
  names: ExactClawNames;
};
