import * as path from 'node:path';

export function readSkillEditWorkspace(output: string): string {
  const matches = [...output.matchAll(/^Workspace: ([^\r\n]*)\r?$/gm)];
  if (matches.length !== 1 || !path.isAbsolute(matches[0][1])) {
    throw new Error(`Expected one absolute Workspace line:\n${output}`);
  }
  return matches[0][1];
}
