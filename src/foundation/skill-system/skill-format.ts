import { hostPath } from '../fs/index.js';
import type { FileSystem } from '../fs/index.js';
import { parseFrontmatterFrame } from '../messaging/index.js';
import { formatErr } from '../node-utils/index.js';

export const SKILL_NAME_NAMESPACE_PATTERN = /^[a-z0-9-]+(\/[a-z0-9-]+)?$/;

/**
 * Phase 1084: 校验/解析失败（frontmatter 损坏、namespace 非法等）。
 * 这类错误在 loadAll 中按单个坏 skill skip（audit LOAD_FAILED），不影响整轮快照。
 */
export class SkillParseError extends Error {
  constructor(
    public readonly skillDir: string,
    message: string,
  ) {
    super(`Skill parse/validation failed: ${skillDir}: ${message}`);
  }
}

/** 按加载同一规则校验技能目录的 frontmatter 与名称命名空间。 */
export async function validateSkillDirectory(
  directory: string,
  fsFactory: (baseDir: string) => FileSystem,
): Promise<void> {
  const content = await fsFactory(directory).read('SKILL.md');
  let rawMeta: Record<string, string>;
  try {
    rawMeta = parseFrontmatterFrame(content, { eofTolerant: true }).meta;
  } catch (parseErr) {
    throw new SkillParseError(directory, `failed to parse frontmatter: ${formatErr(parseErr)}`);
  }
  const name = (rawMeta.name ?? '').replace(/^["']|["']$/g, '') || hostPath.basename(directory);
  if (!SKILL_NAME_NAMESPACE_PATTERN.test(name)) {
    throw new SkillParseError(
      directory,
      `Skill name namespace invalid: ${name}. expected <author>/<skill> or simple-kebab-name matching ${SKILL_NAME_NAMESPACE_PATTERN.source}`,
    );
  }
}
