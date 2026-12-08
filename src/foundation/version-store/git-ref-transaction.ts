import * as path from 'path';

export interface RefGuard { ref: string; expected: string }
export interface RefUpdate { ref: string; expected: string; next: string }
const OID = /^[0-9a-f]{40}$/;
const OWNED_REF = /^refs\/version\/(?:published|operations\/[0-9a-f]{64}|workspace-records\/ws-[0-9a-f]{24})$/;
export function guardedRefTransaction(update: RefUpdate, guard: RefGuard): string {
  if (update.ref === guard.ref || !OWNED_REF.test(update.ref) ||
      !OWNED_REF.test(guard.ref) || !OID.test(update.expected) ||
      !OID.test(update.next) || !OID.test(guard.expected)) {
    throw new Error('invalid private VersionStore ref transaction');
  }
  return [
    'start',
    `verify ${guard.ref} ${guard.expected}`,
    `update ${update.ref} ${update.next} ${update.expected}`,
    'prepare', 'commit', '',
  ].join('\n');
}
export function isExactRefLock(
  failure: { stderr?: string; output: string },
  realGitDir: string,
  refs: readonly string[],
): boolean {
  const diagnostic = `${failure.stderr ?? ''}\n${failure.output}`;
  return refs.some(ref => diagnostic.includes(
    `cannot lock ref '${ref}': Unable to create '${path.join(realGitDir, `${ref}.lock`)}': File exists.`,
  ));
}
