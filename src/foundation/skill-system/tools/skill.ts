/**
 * @module L2c.SkillSystem
 * skill tool - Load own skill library skills from SKILL.md files
 */
import type { Tool, ExecContext } from '../../tools/index.js';
import { formatErr } from '../../node-utils/index.js';
import type { ToolResult } from '../../tool-protocol/index.js';
import type { SkillSystem } from '../registry.js';

const SKILL_TOOL_NAME = 'skill' as const;

export function createSkillTool(skillRegistry: SkillSystem): Tool {
  return {
    name: SKILL_TOOL_NAME,
    profiles: ['full', 'subagent', 'miner'],
    description: 'Load a skill by name from your own skill library. Skills provide domain-specific knowledge and guidelines from SKILL.md files.',
    schema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'The name of the skill to load (e.g., "git-workflow", "code-review")',
        },
      },
      required: ['name'],
    },
    readonly: true,
    idempotent: true,
    async execute(args: Record<string, unknown>, _ctx: ExecContext): Promise<ToolResult> {
      const name = String(args.name);
      try {
        const content = await skillRegistry.loadFull(name);
        return { success: true, content, metadata: { name } };
      } catch (error) {
        const errorMsg = formatErr(error);
        return { success: false, content: `Failed to load skill "${name}": ${errorMsg}`, error: errorMsg };
      }
    },
  };
}
