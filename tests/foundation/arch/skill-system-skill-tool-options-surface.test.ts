import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const skillToolSource = readFileSync(
  new URL('../../../src/foundation/skill-system/tools/skill.ts', import.meta.url),
  'utf8',
);
const barrelSource = readFileSync(
  new URL('../../../src/foundation/skill-system/index.ts', import.meta.url),
  'utf8',
);

describe('SkillSystem skill tool surface is self-only', () => {
  it('createSkillTool takes only skillRegistry and has no options/scope surface', () => {
    expect(skillToolSource).toMatch(/createSkillTool\(skillRegistry:\s*SkillSystem\):\s*Tool/);
    expect(skillToolSource).not.toMatch(/SkillToolOptions|SkillScope|skillVersions|args\.scope/);
    expect(barrelSource).toMatch(/export\s*\{\s*createSkillTool\s*\}\s*from\s*'\.\/tools\/skill\.js';/);
  });
});
