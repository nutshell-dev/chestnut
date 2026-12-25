import { hostPath } from '../fs/index.js';

export const STATUS_SUBDIR = 'status';

/** PM private process state directory; never read by other modules. */
export const PROCESS_DIR_NAME = 'process';

/** Owner-private operation journal root. */
export const OPERATIONS_DIR_NAME = 'operations';

/** Child arrival inputs handed to PM before business assembly. */
export const ARRIVALS_DIR_NAME = 'arrivals';

/** Immutable child exit inputs; never an authorization to retire. */
export const EXITS_DIR_NAME = 'exits';

/** PM-owned cross-generation desired run mode. */
export const RUN_INTENT_FILE = 'run-intent.json';

/** PM-private stable resource identity record (phase 2280 E03). */
export const RESOURCE_STATE_FILE = 'resource.json';

export function getProcessStatusDir(daemonDir: string): string {
  return hostPath.join(daemonDir, STATUS_SUBDIR, PROCESS_DIR_NAME);
}

export function getOperationsDir(daemonDir: string): string {
  return hostPath.join(getProcessStatusDir(daemonDir), OPERATIONS_DIR_NAME);
}

export function getArrivalsDir(daemonDir: string): string {
  return hostPath.join(getProcessStatusDir(daemonDir), ARRIVALS_DIR_NAME);
}

export function getExitsDir(daemonDir: string): string {
  return hostPath.join(getProcessStatusDir(daemonDir), EXITS_DIR_NAME);
}

export function getRunIntentPath(daemonDir: string): string {
  return hostPath.join(getProcessStatusDir(daemonDir), RUN_INTENT_FILE);
}

export function getResourceStatePath(daemonDir: string): string {
  return hostPath.join(getProcessStatusDir(daemonDir), RESOURCE_STATE_FILE);
}
