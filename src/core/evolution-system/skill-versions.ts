import type { AuditLog } from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import { DISPATCH_SKILL_AUDIT_EVENTS } from './dispatch-skill-audit-events.js';
import { createSkillPool } from './skill-pool.js';
import { createSkillPoolEdit } from './skill-pool-edit.js';
import type { VersionStoreAccess } from './version-store-access.js';
import type { SkillVersions } from './version-types.js';

export interface SkillVersionsOptions {
  poolDir: string;
  /** Motion 目录，VersionStore 在其下管理 version-store/。 */
  versionStoreRoot: string;
  rosterPath: string;
  fsFactory(baseDir: string): FileSystem;
  audit: AuditLog;
  versionStore?: VersionStoreAccess;
}

export async function createSkillVersions(opts: SkillVersionsOptions): Promise<SkillVersions> {
  const pool = createSkillPool(opts);
  const edit = createSkillPoolEdit({ pool, fsFactory: opts.fsFactory, audit: opts.audit });
  return {
    createSkill: i => pool.createSkill(i),
    readPublished: n => pool.readPublished(n),
    loadPublished: n => pool.loadPublished(n),
    formatPublishedForContext: () => pool.formatForContext(),
    exportSkillVersion: i => pool.exportPublished(i),
    beginEdit: i => edit.beginEdit(i),
    submitEdit: i => edit.submitEdit(i),
    editStatus: id => edit.editStatus(id),
    skillHistory: n => edit.skillHistory(n),
    async deleteSkill(name) {
      try {
        await pool.deleteSkill(name);
        opts.audit.write(DISPATCH_SKILL_AUDIT_EVENTS.DELETE_COMPLETED, `skill=${name}`, `dir=${opts.poolDir}`);
      } catch (error) {
        opts.audit.write(DISPATCH_SKILL_AUDIT_EVENTS.DELETE_FAILED, `skill=${name}`, `dir=${opts.poolDir}`, `reason=${formatErr(error)}`);
        throw error;
      }
    },
  };
}
