export const DISPATCH_SKILL_AUDIT_EVENTS = {
  VERSION_EDIT_BEGAN: 'skill_version_edit_began',
  VERSION_EDIT_PUBLISHED: 'skill_version_edit_published',
  VERSION_EDIT_CONFLICT: 'skill_version_edit_conflict',
  VERSION_EDIT_VALIDATION_FAILED: 'skill_version_edit_validation_failed',
  DELETE_COMPLETED: 'skill_delete_completed',
  DELETE_FAILED: 'skill_delete_failed',
  LOAD_FAILED: 'skill_load_failed',
} as const;
