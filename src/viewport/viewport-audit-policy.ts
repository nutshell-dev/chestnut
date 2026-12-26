import { VIEWPORT_AUDIT_FILE, VIEWPORT_SNAPSHOT_IGNORE } from '../cli-protocol/index.js';

/** Viewport-owned snapshot exclusion and bounded persistence policy. */
export { VIEWPORT_AUDIT_FILE, VIEWPORT_SNAPSHOT_IGNORE };

/** Bounded live file plus a small, expiring archive window for forensic reads. */
export const VIEWPORT_AUDIT_MAX_SIZE_MB = 16;
export const VIEWPORT_AUDIT_RETENTION_DAYS = 30;
export const VIEWPORT_AUDIT_MAX_ARCHIVES = 8;
