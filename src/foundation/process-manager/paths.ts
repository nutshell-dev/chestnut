import * as path from 'node:path';

export const STATUS_SUBDIR = 'status';

/** PM private process state directory; never read by other modules. */
export const PROCESS_DIR_NAME = 'process';

/** Owner-private operation journal root. */
export const OPERATIONS_DIR_NAME = 'operations';

/** Child arrival inputs handed to PM before business assembly. */
export const ARRIVALS_DIR_NAME = 'arrivals';

export function getProcessStatusDir(daemonDir: string): string {
  return path.join(daemonDir, STATUS_SUBDIR, PROCESS_DIR_NAME);
}

export function getOperationsDir(daemonDir: string): string {
  return path.join(getProcessStatusDir(daemonDir), OPERATIONS_DIR_NAME);
}

export function getArrivalsDir(daemonDir: string): string {
  return path.join(getProcessStatusDir(daemonDir), ARRIVALS_DIR_NAME);
}
