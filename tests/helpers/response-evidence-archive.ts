import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function archiveResponseEvidence(
  caseId: string,
  sourceDir: string,
  metadata: Readonly<Record<string, unknown>>,
): void {
  const root = process.env.CHESTNUT2321_CASE_EVIDENCE;
  if (!root) return;
  if (!/^K0[1-5]$/.test(caseId)) throw new Error(`invalid R14 case id: ${caseId}`);
  mkdirSync(root, { recursive: true });
  const target = join(root, caseId);
  mkdirSync(target); // EEXIST必须失败，不能覆盖原件
  cpSync(sourceDir, join(target, 'raw'), { recursive: true, errorOnExist: true, force: false });
  writeFileSync(join(target, 'case.json'), JSON.stringify({
    ...metadata, schema: 1, caseId,
  }, null, 2) + '\n', { flag: 'wx' });
}
