import { describe, expect, it } from 'vitest';
import { decodeRefCommands } from './operation-test-helper.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const OPERATION = `refs/version/operations/${'c'.repeat(64)}`;

describe('decodeRefCommands', () => {
  it('decodes an ordinary argv update', () => {
    expect(decodeRefCommands(['--git-dir', '/repo/.git', 'update-ref', OPERATION, B, A])).toEqual([
      { kind: 'update', ref: OPERATION, next: B, expected: A },
    ]);
  });

  it('decodes both update and verify commands from a transaction', () => {
    expect(decodeRefCommands(['update-ref', '--stdin'], [
      'start', `verify ${OPERATION} ${A}`, `update refs/version/published ${B} ${A}`,
      'prepare', 'commit', '',
    ].join('\n'))).toEqual([
      { kind: 'verify', ref: OPERATION, expected: A },
      { kind: 'update', ref: 'refs/version/published', next: B, expected: A },
    ]);
  });

  it('does not treat non-update commands as writes', () => {
    expect(decodeRefCommands(['rev-parse', '--verify', OPERATION])).toEqual([]);
  });

  it('does not count a verify-only transaction as a write', () => {
    expect(decodeRefCommands(['update-ref', '--stdin'], `start\nverify ${OPERATION} ${A}\nprepare\ncommit\n`)
      .filter(command => command.kind === 'update')).toEqual([]);
  });

  it('does not decode deletion or other option-led argv forms as publication updates', () => {
    expect(decodeRefCommands(['update-ref', '-d', 'refs/version/published'])).toEqual([]);
    expect(decodeRefCommands(['update-ref', '--stdin'], 'start\nprepare\ncommit\n')).toEqual([]);
  });
});
