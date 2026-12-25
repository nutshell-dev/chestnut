import { hostPath } from '../../../foundation/fs/index.js';
import type { Tool, ExecContext } from '../../../foundation/tools/index.js';
import type { ToolResult } from '../../../foundation/tool-protocol/index.js';
import { formatErr } from '../../../foundation/node-utils/index.js';
import type { FileSystem } from '../../../foundation/fs/index.js';
import type { SkillVersions } from '../version-types.js';
import { DISPATCH_SKILLS_PATH } from '../dispatch-skills-paths.js';

type SkillScope = 'self' | 'dispatch';

export interface DispatchSkillToolDeps {
  skillVersions: Pick<SkillVersions, 'readPublished' | 'exportSkillVersion'>;
  /** systemFs：baseDir 为 Motion 根目录。 */
  fs: FileSystem;
}

export function createDispatchSkillTool(base: Tool, deps: DispatchSkillToolDeps): Tool {
  return {
    ...base,
    readonly: false,
    schema: {
      ...base.schema,
      properties: {
        ...(base.schema.properties as Record<string, unknown>),
        scope: {
          type: 'string',
          enum: ['self', 'dispatch'],
          default: 'self',
          description: "'self' (default) = your own skill library. 'dispatch' = Motion's dispatch skill pool: exports the published version and returns its access hostPath.",
        },
      },
    },
    async execute(args: Record<string, unknown>, ctx: ExecContext): Promise<ToolResult> {
      const scope = (args.scope as SkillScope | undefined) ?? 'self';
      if (scope === 'self') return base.execute(args, ctx);
      if (scope !== 'dispatch') {
        return { success: false, content: `Invalid skill scope: ${String(scope)}`, error: 'invalid_scope' };
      }
      const name = String(args.name);
      try {
        const { sourceVersion } = await deps.skillVersions.readPublished(name);
        const skillDirRel = hostPath.join(DISPATCH_SKILLS_PATH, name);
        if (await deps.fs.exists(skillDirRel)) {
          for (const entry of await deps.fs.list(skillDirRel, { includeDirs: true })) {
            if (entry.isDirectory) await deps.fs.removeDir(hostPath.join(skillDirRel, entry.name));
          }
        }
        const versionRel = hostPath.join(skillDirRel, sourceVersion);
        await deps.fs.ensureDir(versionRel);
        const destination = deps.fs.resolve(versionRel);
        await deps.skillVersions.exportSkillVersion({ name, version: sourceVersion, destination });
        return {
          success: true,
          content: destination,
          metadata: { name, version: sourceVersion, path: destination },
        };
      } catch (error) {
        const errorMsg = formatErr(error);
        return {
          success: false,
          content: `Failed to export dispatch skill "${name}": ${errorMsg}`,
          error: errorMsg,
        };
      }
    },
  };
}
