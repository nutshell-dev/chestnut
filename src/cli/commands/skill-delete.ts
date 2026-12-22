import { getChestnutRoot } from '../../foundation/claw-identity/index.js';
import { requireMotionAccess } from '../../core/claw-topology/index.js';
import { SkillVersionError, type createSkillVersions } from '../../core/evolution-system/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import type { FileSystem } from '../../foundation/fs/index.js';
import { CliError } from '../errors.js';
import { getCapturedCliMotionAccess } from '../motion-cli-guard.js';
import { createDispatchVersions, toCliError } from './skill.js';
import { DEFAULT_CLI_OUTPUT, type CliOutput } from '../output.js';

/** Delete one dispatch skill and all of its repository-local edit state. */
export async function dispatchSkillDeleteCommand(
  deps: { fsFactory(baseDir: string): FileSystem; readonly output?: CliOutput },
  name: string,
  extraDeps?: { audit?: AuditLog; createSkillVersions?: typeof createSkillVersions },
): Promise<void> {
  requireMotionAccess(getCapturedCliMotionAccess('dispatch'), 'dispatch', 'dispatch-skill/delete');
  const versions = await createDispatchVersions(
    deps,
    getChestnutRoot(),
    extraDeps?.audit,
    extraDeps?.createSkillVersions,
  );
  try {
    await versions.deleteSkill(name);
  } catch (error) {
    if (error instanceof SkillVersionError && error.kind === 'not_found') {
      throw new CliError(`Unknown dispatch skill "${name}" (nothing deleted)`, { cause: error });
    }
    throw toCliError(error);
  }
  (deps.output ?? DEFAULT_CLI_OUTPUT).stdout.write(`Deleted dispatch skill "${name}" (its repository, edit workspaces and history are removed)\n`);
}
