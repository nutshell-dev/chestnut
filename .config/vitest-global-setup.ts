/**
 * vitest globalSetup — auto-build dist/cli.js if missing or stale (phase 245 + 248).
 *
 * Background: a small number of CLI smoke tests
 * (tests/cli/parseint-nan-guard-smoke.test.ts +
 *  tests/cli/program-top-level-help-claw-term.test.ts)
 * spawn the built CLI subprocess at runtime. They guard against the
 * worktree-with-no-dist state with `if (!existsSync(CLI_ENTRY)) throw`,
 * which previously surfaced as stable failures after `git worktree add`
 * until the developer manually ran `pnpm build`.
 *
 * Two failure modes are now covered:
 * - Missing dist (phase 245): `existsSync(distCli)` false → build.
 * - Stale dist (phase 248): any src tree mtime > dist/cli.js mtime → build.
 *
 * The staleness check walks src/ once per vitest invocation (~50-150ms on
 * APFS for ~500 files) and triggers a rebuild when the developer has edited
 * source after the last build. This prevents the "I edited the CLI but
 * forgot to rebuild and the smoke tests still pass against the old binary"
 * false-success class.
 *
 * Known limits (documented, intentionally):
 * - Non-.ts assets (templates / skills copied via `pnpm run copy-templates`
 *   + `pnpm run copy-skills`) live under src/templates and src/skills —
 *   they are walked as part of src/, so changes under those subdirectories
 *   also trigger rebuild.
 * - `git checkout` between branches may leave src mtime older than dist
 *   even though the actual content differs. We do not attempt to detect
 *   this; the developer is responsible for `pnpm build` after a branch
 *   switch that crosses CLI changes.
 * - The walker uses try/catch around each fs op; any unexpected error
 *   falls through to a conservative build to avoid spurious test failures.
 */

import { existsSync, statSync, readdirSync, rmSync } from 'node:fs';
import fs from 'node:fs';
import { spawnSync, execSync } from 'node:child_process';
import * as path from 'node:path';
import * as os from 'node:os';
import { randomUUID } from 'node:crypto';
import type { TestProject } from 'vitest/node';
import { inspectRetention, RETENTION_RECORD_FILENAME } from '../tests/utils/resource-retention.js';

// 在重定向 TMPDIR 前保存真实系统 tmpdir，供 teardown/reclaim 使用。
// watch 热重载时复用首次捕获的 CHESTNUT_HOST_TMPDIR，防止二次重定向到 run root。
const HOST_TMPDIR = process.env.CHESTNUT_HOST_TMPDIR ?? os.tmpdir();

function getMaxMtime(dir: string): number {
  let max = 0;
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          const sub = getMaxMtime(full);
          if (sub > max) max = sub;
        } else if (entry.isFile()) {
          const m = statSync(full).mtimeMs;
          if (m > max) max = m;
        }
      } catch {
        // silent: per-entry failures (broken symlink, race with editor swap) — skip the entry,
        // let the rest of the walk decide. Worst case: we miss one file's mtime; if it was the
        // newest, we miss a needed rebuild, and the smoke test would catch the divergence.
      }
    }
  } catch {
    // silent: dir-level failures — treat as "no useful signal" and let caller fall through to build
  }
  return max;
}

function runBuild(cwd: string, reason: string): void {
  process.stderr.write(`[vitest-globalSetup] ${reason} — running pnpm build...\n`);
  const r = spawnSync('pnpm', ['run', 'build'], { stdio: 'inherit', cwd });
  if (r.status !== 0) {
    throw new Error(
      `[vitest-globalSetup] pnpm build failed (exit ${r.status}); CLI smoke tests will fail without a current dist/cli.js`,
    );
  }
}

const RUN_ROOT_PREFIX = 'chestnut-run-';
export const STALE_AGE_MS = 10 * 60 * 1000; // 10 minutes
export interface RunManifest {
  invocationId: string;
  pid: number;
  worktree: string;
  startedAt: string;
  runRoot: string;
}

function createRunRoot(): RunManifest {
  const invocationId = randomUUID();
  // 始终在真实系统 tmpdir 下创建 run root（此时 TMPDIR 尚未被重定向）
  const runRoot = path.join(HOST_TMPDIR, `${RUN_ROOT_PREFIX}${invocationId}`);
  fs.mkdirSync(runRoot, { recursive: true });

  const manifest: RunManifest = {
    invocationId,
    pid: process.pid,
    worktree: process.cwd(),
    startedAt: new Date().toISOString(),
    runRoot,
  };

  fs.writeFileSync(
    path.join(runRoot, 'manifest.json'),
    JSON.stringify(manifest, null, 2),
  );

  // 写入环境变量供 worker 读取
  process.env.CHESTNUT_RUN_ROOT = runRoot;
  process.env.CHESTNUT_INVOCATION_ID = invocationId;
  process.env.CHESTNUT_HOST_TMPDIR = HOST_TMPDIR;

  // 回收过期运行目录（owner 已失效的）
  reclaimStaleRunRoots(HOST_TMPDIR, invocationId);

  return manifest;
}

export function reclaimStaleRunRoots(hostTmpdir: string, currentInvocationId: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(hostTmpdir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(RUN_ROOT_PREFIX)) continue;

    const runPath = path.join(hostTmpdir, entry.name);
    const manifestPath = path.join(runPath, 'manifest.json');

    let manifest: RunManifest | null = null;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    } catch {
      // 无 manifest 或损坏 → 安全跳过（不删未知目录）
      continue;
    }
    if (manifest === null) continue;

    // 不回收当前 invocation
    if (manifest.invocationId === currentInvocationId) continue;

    // 核 owner 是否存活 + 过期
    if (isOwnerAlive(manifest) || !isRunRootStale(runPath)) continue;

    // 未解决的资源失败证据不能被后续运行按年龄回收；检查异常同样保守保留。
    const retention = inspectRetention(runPath);
    if (retention.kind === 'preserve') {
      const scopes = retention.scopeIds.length === 0 ? 'legacy' : String(retention.scopeIds.length);
      process.stderr.write(
        `[vitest-globalSetup] preserving resource-failure run root: ${runPath} ` +
        `record=${RETENTION_RECORD_FILENAME} scopes=${scopes} reasonKinds=${retention.reasons.length}\n`,
      );
      continue;
    }
    if (retention.kind === 'indeterminate') {
      process.stderr.write(`[vitest-globalSetup] cannot inspect retention; preserving ${runPath}: ${retention.error}\n`);
      continue;
    }

    // 回收
    try {
      rmSync(runPath, { recursive: true, force: true });
      process.stderr.write(`[vitest-globalSetup] reclaimed stale run root: ${runPath}\n`);
    } catch (err) {
      process.stderr.write(`[vitest-globalSetup] failed to reclaim ${runPath}: ${err}\n`);
    }
  }
}

// phase 1011: cache git worktree list so reclaimStaleRunRoots only shells out once per invocation.
// phase 1013: distinguish "git command failed" from "git succeeded but worktree not registered".
type WorktreeResult = { ok: true; paths: Set<string> } | { ok: false };

let registeredWorktrees: WorktreeResult | null = null;

function getRegisteredWorktrees(): WorktreeResult {
  if (registeredWorktrees) return registeredWorktrees;
  try {
    const list = execSync('git worktree list --porcelain', {
      encoding: 'utf-8',
      timeout: 2000,
    });
    const paths = new Set<string>();
    for (const line of list.split('\n')) {
      if (line.startsWith('worktree ')) {
        paths.add(line.slice('worktree '.length));
      }
    }
    registeredWorktrees = { ok: true, paths };
  } catch {
    // git 命令失败 → isOwnerAlive 会 fall back 到目录存在检查
    registeredWorktrees = { ok: false };
  }
  return registeredWorktrees;
}

function isOwnerAlive(manifest: RunManifest): boolean {
  // 1. PID 存活检查
  try {
    process.kill(manifest.pid, 0); // signal 0 = 只检查不发送
  } catch {
    return false; // ESRCH: PID 不存在
  }

  // 2. worktree 是否仍被当前 git 仓库注册
  // phase 1008: 用 git worktree list 判断路径是否仍注册，避免主仓库目录永远存在导致 PID 复用时误认存活。
  // phase 1011: 缓存结果，避免每个 run root 都执行一次 git worktree list。
  // phase 1013: Git 失败才 fall back 到 statSync；Git 成功且未注册 → 明确判定 owner dead。
  const wts = getRegisteredWorktrees();
  if (wts.ok) {
    return wts.paths.has(manifest.worktree); // 注册 → alive；未注册 → dead
  }

  // git 命令失败 → 保守：目录存在即认为可能存活
  try {
    if (fs.statSync(manifest.worktree).isDirectory()) return true;
  } catch { /* fall through */ }

  return false;
}

function isRunRootStale(runPath: string): boolean {
  try {
    const stats = fs.statSync(runPath);
    return Date.now() - stats.mtimeMs > STALE_AGE_MS;
  } catch {
    return false;
  }
}

export function createRunRootTeardown(manifest: RunManifest): () => Promise<void> {
  return async function teardown() {
    const failureMarker = path.join(manifest.runRoot, RETENTION_RECORD_FILENAME);
    const retention = inspectRetention(manifest.runRoot);
    if (retention.kind === 'indeterminate') {
      throw new Error(
        `[vitest-teardown] Failed to inspect retention ${failureMarker}; ` +
        `preserving run root ${manifest.runRoot}: ${retention.error}`,
        { cause: retention.error },
      );
    }
    if (retention.kind === 'preserve') {
      throw new Error(
        `[vitest-teardown] Resource retention requires preserving run root ${manifest.runRoot}; ` +
        `record=${failureMarker} scopes=${retention.scopeIds.join(',') || 'legacy'} ` +
        `reasons=${retention.reasons.join(',')}`,
      );
    }

    const keep = process.env.CHESTNUT_KEEP_TEST_TMP === '1';
    if (keep) {
      console.warn(`[vitest-teardown] CHESTNUT_KEEP_TEST_TMP=1, preserving run root: ${manifest.runRoot}`);
      return;
    }
    try {
      await fs.promises.rm(manifest.runRoot, { recursive: true, force: true });
    } catch (err) {
      // teardown 失败必须让 invocation 失败
      throw new Error(
        `[vitest-teardown] Failed to remove run root ${manifest.runRoot}: ${err}`,
        { cause: err },
      );
    }
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    chestnutChildCompileCache: { directory?: string; disabled?: string };
  }
}

/** Share compiled code, never module state, between this run's Node children. */
export function configureChildCompileCache(
  runRoot: string,
  coverageEnabled: boolean,
  env: NodeJS.ProcessEnv = process.env,
): () => Promise<void> {
  const previousCache = env.NODE_COMPILE_CACHE;
  const previousDisable = env.NODE_DISABLE_COMPILE_CACHE;
  let ownedCache: string | undefined;
  if (coverageEnabled || env.NODE_V8_COVERAGE !== undefined) {
    // V8 reports less precise coverage for functions deserialized from code cache.
    env.NODE_DISABLE_COMPILE_CACHE = '1';
  } else if (previousDisable !== '1' && previousCache === undefined) {
    ownedCache = path.join(runRoot, '.node-compile-cache');
    fs.mkdirSync(ownedCache);
    env.NODE_COMPILE_CACHE = ownedCache;
  }
  return async () => {
    try {
      // This derived cache is expendable even when failure evidence retains the
      // run root. Caller-supplied caches and all runtime evidence remain owned
      // by their existing lifecycle, not this optimization.
      if (ownedCache !== undefined) await fs.promises.rm(ownedCache, { recursive: true, force: true });
    } finally {
      if (previousCache === undefined) delete env.NODE_COMPILE_CACHE;
      else env.NODE_COMPILE_CACHE = previousCache;
      if (previousDisable === undefined) delete env.NODE_DISABLE_COMPILE_CACHE;
      else env.NODE_DISABLE_COMPILE_CACHE = previousDisable;
    }
  };
}

const DARWIN_SHIM_BIN_DIR = '/usr/bin';
const DARWIN_SHIM_GIT = path.posix.join(DARWIN_SHIM_BIN_DIR, 'git');

export interface DirectGitPathDeps {
  platform?: NodeJS.Platform;
  isExecutable?: (filePath: string) => boolean;
  resolveRealGit?: () => string | null;
}

function defaultIsExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function defaultResolveRealGit(): string | null {
  try {
    const result = spawnSync('xcrun', ['-f', 'git'], { encoding: 'utf-8', timeout: 2000 });
    if (result.status !== 0) return null;
    const resolved = result.stdout.trim();
    return resolved.length > 0 ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Avoid the macOS /usr/bin/git xcrun shim only when it is the first git on PATH.
 * The real binary's directory goes immediately before /usr/bin, preserving all
 * higher-priority user and test PATH entries.
 */
export function configureDirectGitPath(
  env: NodeJS.ProcessEnv = process.env,
  deps: DirectGitPathDeps = {},
): () => void {
  const noop = () => {};
  const platform = deps.platform ?? process.platform;
  if (platform !== 'darwin' || env.CHESTNUT_DISABLE_DIRECT_GIT_PATH === '1') return noop;

  const previousPath = env.PATH;
  if (!previousPath) return noop;

  const entries = previousPath.split(path.posix.delimiter);
  const usrBinIndex = entries.indexOf(DARWIN_SHIM_BIN_DIR);
  if (usrBinIndex < 0) return noop;

  const isExecutable = deps.isExecutable ?? defaultIsExecutable;
  let firstGitDir: string | undefined;
  for (const dir of entries) {
    if (!dir) continue;
    if (isExecutable(path.posix.join(dir, 'git'))) {
      firstGitDir = dir;
      break;
    }
  }
  if (firstGitDir !== DARWIN_SHIM_BIN_DIR) return noop;

  const realGit = (deps.resolveRealGit ?? defaultResolveRealGit)();
  if (!realGit || realGit === DARWIN_SHIM_GIT || !isExecutable(realGit)) return noop;

  const realDir = path.posix.dirname(realGit);
  if (!realDir || realDir === DARWIN_SHIM_BIN_DIR) return noop;
  if (entries[usrBinIndex - 1] === realDir) return noop;

  const cleaned = entries.filter(entry => entry !== realDir);
  const targetIndex = cleaned.indexOf(DARWIN_SHIM_BIN_DIR);
  if (targetIndex < 0) return noop;
  cleaned.splice(targetIndex, 0, realDir);
  env.PATH = cleaned.join(path.posix.delimiter);

  return () => {
    env.PATH = previousPath;
  };
}

export default function globalSetup(project: TestProject): () => Promise<void> {
  // 先创建运行根目录，让 worker 在测试运行期间可读取 CHESTNUT_RUN_ROOT
  const manifest = createRunRoot();

  // TMPDIR 重定向——让 worker 内的 os.tmpdir() 返回 run root
  process.env.TMPDIR = manifest.runRoot;
  process.env.TMP = manifest.runRoot;
  process.env.TEMP = manifest.runRoot;
  const restoreDirectGitPath = configureDirectGitPath(process.env);

  const cwd = process.cwd();
  const distCli = path.join(cwd, 'dist', 'cli.js');
  const srcDir = path.join(cwd, 'src');

  if (!existsSync(distCli)) {
    runBuild(cwd, 'dist/cli.js missing');
  } else {
    let distMtime = 0;
    try {
      distMtime = statSync(distCli).mtimeMs;
    } catch {
      // existsSync said yes but stat failed (race?). Conservative: rebuild.
      runBuild(cwd, 'dist/cli.js stat unreadable');
    }

    const srcMtime = getMaxMtime(srcDir);
    if (srcMtime > distMtime) {
      runBuild(cwd, 'src newer than dist/cli.js');
    }
  }

  // Global teardown precedes Vitest pool.close(). Do not enable native caching
  // in workers at startup: their exit flush would race run-root cleanup.
  const childEnv = { ...process.env };
  const releaseCache = configureChildCompileCache(manifest.runRoot, project.globalConfig.coverage.enabled, childEnv);
  project.provide('chestnutChildCompileCache', {
    directory: childEnv.NODE_COMPILE_CACHE,
    disabled: childEnv.NODE_DISABLE_COMPILE_CACHE,
  });
  const teardown = createRunRootTeardown(manifest);
  return async () => {
    const errors: unknown[] = [];
    try { restoreDirectGitPath(); } catch (error) { errors.push(error); }
    try { await releaseCache(); } catch (error) { errors.push(error); }
    try { await teardown(); } catch (error) { errors.push(error); }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Test cache and run-root cleanup failed');
  };
}
