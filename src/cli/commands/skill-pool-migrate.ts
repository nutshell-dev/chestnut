/**
 * Phase 2336 Step F-4: the sole external single-pool migration entry.
 *
 * The caller explicitly binds an isolated clawspace and, for prepare, an
 * authorized normalized absolute domain parent. This command never enables
 * domain writes and never infers authorization for a real deployment.
 */
import * as path from 'path';
import { requireMotionAccess } from '../../core/claw-topology/index.js';
import { noopAuditLog, type AuditLog } from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { getChestnutRoot } from '../../foundation/claw-identity/index.js';
import {
  createSkillDomainMigration,
  SkillDomainMigrationError,
  type SkillDomainMigrationRecord,
} from '../../foundation/skill-system/index.js';
import { CliError } from '../errors.js';
import { getCapturedCliMotionAccess } from '../motion-cli-guard.js';
import { resolveDispatchPoolBinding } from './skill.js';

export type SkillPoolMigrateAction = 'prepare' | 'cutover' | 'rollback' | 'status';

export interface SkillPoolMigrateOptions {
  clawspace: string;
  domainParent?: string;
}

export interface SkillPoolMigrateExtraDeps {
  audit?: AuditLog;
  createMigration?: typeof createSkillDomainMigration;
}

export interface SkillPoolMigrateDeps {
  fsFactory(baseDir: string): FileSystem;
}

function absoluteOption(value: string, flag: string): string {
  if (!path.isAbsolute(value) || path.normalize(value) !== value) {
    throw new CliError(`${flag} must be a normalized absolute path; relative paths cannot escape the authorized assembly`);
  }
  return value;
}

function warning(): string {
  return 'WARNING: while the fence is present, old processes fail both reads and writes; restart old Motion processes on new code after cutover. '
    + 'This command acts only on the caller-specified isolated pool (--pool-root); real deployment requires separate authorization. '
    + 'Domain writes remain disabled; enable-writes is not implemented in F-4.';
}

function output(record: SkillDomainMigrationRecord): void {
  process.stdout.write(`${JSON.stringify({
    migrationId: record.migrationId,
    state: record.state,
    poolId: record.poolId,
    epoch: record.epoch,
    viewId: record.cutoverEvidence?.viewId ?? null,
    rollbackCount: record.rollbacks.length,
    writesEnabled: false,
  }, null, 2)}\n`);
}

/** Handler repeats the Motion check rather than relying only on Commander preAction. */
export async function skillPoolMigrateCommand(
  deps: SkillPoolMigrateDeps,
  action: SkillPoolMigrateAction,
  migrationId: string,
  options: SkillPoolMigrateOptions,
  extraDeps: SkillPoolMigrateExtraDeps = {},
): Promise<void> {
  const operation = action === 'status' ? 'read' : 'configure';
  requireMotionAccess(
    getCapturedCliMotionAccess(operation),
    operation,
    `skill/pool-migrate/${action}`,
  );
  const clawspace = absoluteOption(options.clawspace, '--pool-root');
  if (action === 'prepare') {
    if (options.domainParent === undefined) {
      throw new CliError('--domain-parent is required for prepare and must be explicitly authorized');
    }
  } else if (options.domainParent !== undefined) {
    throw new CliError('--domain-parent is accepted only by prepare; later actions reuse the persisted authorized parent');
  }
  const binding = resolveDispatchPoolBinding(getChestnutRoot(), clawspace);
  const migration = (extraDeps.createMigration ?? createSkillDomainMigration)({
    fsFactory: deps.fsFactory,
    audit: extraDeps.audit ?? noopAuditLog,
  });
  try {
    let record: SkillDomainMigrationRecord;
    if (action === 'prepare') {
      record = await migration.prepareOrResume({
        migrationId,
        binding,
        domainParent: absoluteOption(options.domainParent!, '--domain-parent'),
      });
    } else if (action === 'cutover') {
      record = await migration.cutover({ binding, migrationId });
    } else if (action === 'rollback') {
      record = await migration.rollback({ binding, migrationId });
    } else {
      record = (await migration.status({ binding, migrationId })).record;
    }
    process.stdout.write(`${warning()}\n`);
    output(record);
  } catch (error) {
    if (error instanceof SkillDomainMigrationError) {
      throw new CliError(`Skill pool migration error (${error.kind}): ${error.message}`, { cause: error });
    }
    throw error;
  }
}

