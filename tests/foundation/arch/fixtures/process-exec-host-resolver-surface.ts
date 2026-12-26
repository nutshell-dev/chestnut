import {
  resolveHostCommand,
  resolveHostScript,
  type ResolvedHostCommand,
  type ResolvedHostScript,
} from '../../../../src/foundation/process-exec/index.js';

type AssertExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never;

export const commandResolverSignatureExact: AssertExact<
  typeof resolveHostCommand,
  (command: string) => ResolvedHostCommand
> = true;

export const scriptResolverSignatureExact: AssertExact<
  typeof resolveHostScript,
  (scriptPath: string) => ResolvedHostScript
> = true;

export function rejectedHostResolverSurface(): void {
  // @ts-expect-error host command resolver never accepts an explicit platform argument
  void resolveHostCommand('echo hi', 'linux');
  // @ts-expect-error host script resolver never accepts an explicit platform argument
  void resolveHostScript('/tmp/a.sh', 'win32');
}
