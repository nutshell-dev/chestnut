import { VersionStoreError } from './version-types.js';

const OBSERVED_CONFIG_KEYS = new Set([
  'user.name', 'user.email', 'chestnut.versionstore', 'core.fsync', 'core.fsyncmethod',
]);

function invalidConfig(message: string, evidence: string): never {
  throw new VersionStoreError('observation_failed', message, {
    context: { stage: 'observe', evidence: [evidence], commit: { kind: 'unknown' } },
  });
}

/** Parse only the five repository-observation keys emitted by Git's NUL format. */
export function parseObservedConfig(raw: string): Record<string, string> {
  if (!raw.endsWith('\0')) invalidConfig('config output lacks final delimiter', raw);
  const values: Record<string, string> = {};
  for (const frame of raw.slice(0, -1).split('\0')) {
    const at = frame.indexOf('\n');
    const key = at < 0 ? frame : frame.slice(0, at);
    if (!OBSERVED_CONFIG_KEYS.has(key)) invalidConfig('unexpected config output key', frame);
    values[key === 'core.fsyncmethod' ? 'core.fsyncMethod' : key] =
      (at < 0 ? '' : frame.slice(at + 1)).trim();
  }
  return values;
}
