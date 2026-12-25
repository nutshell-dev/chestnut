import { describe, expect, it, vi } from 'vitest';
import type { FileSystem } from '../../../src/foundation/fs/types.js';
import { inspectOwnerOnlyMode, restrictToOwnerSync } from '../../../src/foundation/fs/permissions.js';

function makeFs(mode = 0o100600) {
  const chmodSync = vi.fn();
  const statSync = vi.fn(() => ({ mode }));
  const fs = { chmodSync, statSync } as unknown as FileSystem;
  return { fs, chmodSync, statSync };
}

describe('restrictToOwnerSync', () => {
  it.each(['darwin', 'linux'] as const)('applies 0o600 to file and 0o700 to directory on %s', (platform) => {
    const { fs, chmodSync } = makeFs();
    restrictToOwnerSync(fs, 'a.txt', 'file', platform);
    restrictToOwnerSync(fs, 'dir', 'directory', platform);
    expect(chmodSync).toHaveBeenNthCalledWith(1, 'a.txt', 0o600);
    expect(chmodSync).toHaveBeenNthCalledWith(2, 'dir', 0o700);
  });

  it('is a no-op on win32', () => {
    const { fs, chmodSync } = makeFs();
    restrictToOwnerSync(fs, 'a.txt', 'file', 'win32');
    restrictToOwnerSync(fs, 'dir', 'directory', 'win32');
    expect(chmodSync).not.toHaveBeenCalled();
  });
});

describe('inspectOwnerOnlyMode', () => {
  it('returns unsupported on win32 without statSync', () => {
    const { fs, statSync } = makeFs();
    expect(inspectOwnerOnlyMode(fs, 'a.txt', 'win32')).toEqual({ supported: false });
    expect(statSync).not.toHaveBeenCalled();
  });

  it.each([
    [0o100600, 0o600, true],
    [0o100644, 0o644, false],
    [0o100640, 0o640, false],
  ] as const)('inspects mode %o on POSIX', (rawMode, expectedMode, ownerOnly) => {
    const { fs } = makeFs(rawMode);
    expect(inspectOwnerOnlyMode(fs, 'a.txt', 'darwin')).toEqual({
      supported: true,
      ownerOnly,
      mode: expectedMode,
    });
  });
});
