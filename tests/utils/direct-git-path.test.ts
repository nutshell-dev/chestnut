import { describe, expect, it, vi } from 'vitest';
import { configureDirectGitPath } from '../../.config/vitest-global-setup.js';

const REAL_GIT = '/Library/Developer/CommandLineTools/usr/bin/git';
const REAL_GIT_DIR = '/Library/Developer/CommandLineTools/usr/bin';
const SHIM_GIT = '/usr/bin/git';

function executable(...paths: string[]): (filePath: string) => boolean {
  const allowed = new Set(paths);
  return filePath => allowed.has(filePath);
}

describe('configureDirectGitPath', () => {
  it('inserts the real git directory immediately before /usr/bin without shadowing earlier entries', () => {
    const env = { PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' };
    const restore = configureDirectGitPath(env, {
      platform: 'darwin',
      isExecutable: executable(SHIM_GIT, REAL_GIT),
      resolveRealGit: () => REAL_GIT,
    });

    expect(env.PATH).toBe(`/opt/homebrew/bin:/usr/local/bin:${REAL_GIT_DIR}:/usr/bin:/bin`);
    restore();
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin');
  });

  it('does not resolve or modify PATH on non-macOS platforms', () => {
    const env = { PATH: '/usr/bin:/bin' };
    const resolveRealGit = vi.fn(() => REAL_GIT);
    const restore = configureDirectGitPath(env, {
      platform: 'linux',
      isExecutable: executable(SHIM_GIT, REAL_GIT),
      resolveRealGit,
    });

    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(resolveRealGit).not.toHaveBeenCalled();
    restore();
    expect(env.PATH).toBe('/usr/bin:/bin');
  });

  it('preserves a custom or Homebrew git with higher priority', () => {
    for (const customGit of ['/opt/homebrew/bin/git', '/tmp/test-git-bin/git']) {
      const originalPath = `${customGit.slice(0, -'/git'.length)}:/usr/bin:/bin`;
      const env = { PATH: originalPath };
      const resolveRealGit = vi.fn(() => REAL_GIT);
      configureDirectGitPath(env, {
        platform: 'darwin',
        isExecutable: executable(customGit, SHIM_GIT, REAL_GIT),
        resolveRealGit,
      });

      expect(env.PATH).toBe(originalPath);
      expect(resolveRealGit).not.toHaveBeenCalled();
    }
  });

  it('is idempotent when the real git directory already precedes /usr/bin', () => {
    const originalPath = `${REAL_GIT_DIR}:/usr/bin:/bin`;
    const env = { PATH: originalPath };
    const resolveRealGit = vi.fn(() => REAL_GIT);
    configureDirectGitPath(env, {
      platform: 'darwin',
      isExecutable: executable(SHIM_GIT, REAL_GIT),
      resolveRealGit,
    });

    expect(env.PATH).toBe(originalPath);
    expect(resolveRealGit).not.toHaveBeenCalled();
  });

  it('moves a later real git directory before /usr/bin without duplicates', () => {
    const env = { PATH: `/usr/bin:/bin:${REAL_GIT_DIR}` };
    const restore = configureDirectGitPath(env, {
      platform: 'darwin',
      isExecutable: executable(SHIM_GIT, REAL_GIT),
      resolveRealGit: () => REAL_GIT,
    });

    expect(env.PATH).toBe(`${REAL_GIT_DIR}:/usr/bin:/bin`);
    restore();
    expect(env.PATH).toBe(`/usr/bin:/bin:${REAL_GIT_DIR}`);
  });

  it.each([
    { name: 'resolution fails', realGit: null, executables: [SHIM_GIT] },
    { name: 'resolved git is not executable', realGit: REAL_GIT, executables: [SHIM_GIT] },
    { name: 'resolver returns the shim', realGit: SHIM_GIT, executables: [SHIM_GIT] },
  ])('silently leaves PATH unchanged when $name', ({ realGit, executables }) => {
    const env = { PATH: '/usr/bin:/bin' };
    expect(() => configureDirectGitPath(env, {
      platform: 'darwin',
      isExecutable: executable(...executables),
      resolveRealGit: () => realGit,
    })).not.toThrow();
    expect(env.PATH).toBe('/usr/bin:/bin');
  });

  it('honors the explicit escape hatch without resolving git', () => {
    const env = { PATH: '/usr/bin:/bin', CHESTNUT_DISABLE_DIRECT_GIT_PATH: '1' };
    const resolveRealGit = vi.fn(() => REAL_GIT);
    configureDirectGitPath(env, {
      platform: 'darwin',
      isExecutable: executable(SHIM_GIT, REAL_GIT),
      resolveRealGit,
    });

    expect(env.PATH).toBe('/usr/bin:/bin');
    expect(resolveRealGit).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'PATH is absent', env: {} as NodeJS.ProcessEnv },
    { name: 'PATH has no /usr/bin', env: { PATH: '/opt/homebrew/bin:/bin' } },
  ])('does nothing when $name', ({ env }) => {
    const previousPath = env.PATH;
    const resolveRealGit = vi.fn(() => REAL_GIT);
    configureDirectGitPath(env, {
      platform: 'darwin',
      isExecutable: executable(SHIM_GIT, REAL_GIT),
      resolveRealGit,
    });
    expect(env.PATH).toBe(previousPath);
    expect(resolveRealGit).not.toHaveBeenCalled();
  });
});
