/**
 * VersionStore audit event names and file ownership.
 *
 * The ten snapshot_version_* values retain their original wire format; their
 * sole owner is now L2a.VersionStore rather than Snapshot. Two independently
 * named events cover library deletion.
 */
export const VERSION_STORE_AUDIT_EVENTS = {
  VERSION_INIT_FAILED: 'snapshot_version_init_failed',
  VERSION_WORKSPACE_BEGAN: 'snapshot_version_workspace_began',
  VERSION_SAVED: 'snapshot_version_saved',
  VERSION_SAVE_FAILED: 'snapshot_version_save_failed',
  VERSION_PUBLISHED: 'snapshot_version_published',
  VERSION_PUBLISH_CONFLICT: 'snapshot_version_publish_conflict',
  VERSION_PUBLISH_BUSY: 'snapshot_version_publish_busy',
  VERSION_PUBLISH_FAILED: 'snapshot_version_publish_failed',
  VERSION_EXPORTED: 'snapshot_version_exported',
  VERSION_EXPORT_FAILED: 'snapshot_version_export_failed',
  BACKEND_DIAGNOSTIC: 'directory_version_backend_diagnostic',
  LIBRARY_DELETED: 'directory_version_library_deleted',
  LIBRARY_DELETE_FAILED: 'directory_version_library_delete_failed',
} as const;

export const VERSION_STORE_FILE_ROUTING: Readonly<Record<string, 'audit'>> = {
  snapshot_version_init_failed: 'audit',
  snapshot_version_workspace_began: 'audit',
  snapshot_version_saved: 'audit',
  snapshot_version_save_failed: 'audit',
  snapshot_version_published: 'audit',
  snapshot_version_publish_conflict: 'audit',
  snapshot_version_publish_busy: 'audit',
  snapshot_version_publish_failed: 'audit',
  snapshot_version_exported: 'audit',
  snapshot_version_export_failed: 'audit',
  directory_version_backend_diagnostic: 'audit',
  directory_version_library_deleted: 'audit',
  directory_version_library_delete_failed: 'audit',
} as const;
