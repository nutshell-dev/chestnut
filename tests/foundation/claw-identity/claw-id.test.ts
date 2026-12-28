import { describe, expect, it } from 'vitest';
import {
  CLAWSPACE_DIR,
  CLAW_AUTH_POLICY_FILE,
  CLAW_HEARTBEAT_FILE,
  CLAW_IDENTITY_FILE,
  CLAW_MEMORY_FILE,
  CLAW_SOUL_FILE,
  CLAW_SPEC_FILE,
  CLAW_USER_FILE,
  TASKS_SYNC_DIR,
  makeClawId,
} from '../../../src/foundation/claw-identity/index.js';

describe('makeClawId', () => {
  // @verifies ClawIdentity-INPUT
  it.each(['alpha', 'claw-1_ok', 'a.b', 'claw_中文'])('preserves valid id %j', input => {
    expect(makeClawId(input)).toBe(input);
  });

  // @verifies ClawIdentity-INPUT
  it.each([
    ['empty string', ''],
    ['single dot', '.'],
    ['leading dot: hidden', '.hidden'],
    ['leading dot: env', '.env'],
    ['forward slash: relative', 'foo/bar'],
    ['forward slash: absolute', '/abs'],
    ['backslash', 'foo\\bar'],
    ['double dot: alone', '..'],
    ['double dot: traversal', '../escape'],
    ['double dot: embedded', 'a..b'],
    ['control character: NUL', 'a\x00b'],
    ['control character: newline', 'a\nb'],
    ['control character: unit separator', 'a\x1fb'],
  ])('rejects %s', (_label, input) => {
    expect(() => makeClawId(input)).toThrow(/invalid claw id/i);
  });
});

describe('ClawIdentity naming constants', () => {
  // @verifies ClawIdentity-NAMES
  it('exports the exact single-claw file and directory names', () => {
    expect({
      CLAW_SPEC_FILE,
      CLAW_MEMORY_FILE,
      CLAW_IDENTITY_FILE,
      CLAW_SOUL_FILE,
      CLAW_USER_FILE,
      CLAW_AUTH_POLICY_FILE,
      CLAW_HEARTBEAT_FILE,
      CLAWSPACE_DIR,
      TASKS_SYNC_DIR,
    }).toEqual({
      CLAW_SPEC_FILE: 'AGENTS.md',
      CLAW_MEMORY_FILE: 'MEMORY.md',
      CLAW_IDENTITY_FILE: 'IDENTITY.md',
      CLAW_SOUL_FILE: 'SOUL.md',
      CLAW_USER_FILE: 'USER.md',
      CLAW_AUTH_POLICY_FILE: 'AUTH_POLICY.md',
      CLAW_HEARTBEAT_FILE: 'HEARTBEAT.md',
      CLAWSPACE_DIR: 'clawspace',
      TASKS_SYNC_DIR: 'tasks/sync',
    });
  });
});
