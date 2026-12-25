/**
 * @module L6.Watchdog.Context
 * Module-level singleton state for watchdog daemon.
 *
 * Phase 1396 Step H: retired crash/inactivity/subscription cron state.
 * Phase 1974 Step C: executor restart durable state 随 executor recovery 退役；
 * 只保留 motion restart durable state。
 */

import * as path from 'path';
import { resolveWatchdogEntry } from './entry-resolver.js';
import { getWatchdogNamedSubrootDir } from './instance-root.js';
import { MOTION_CLAW_ID } from '../core/claw-topology/index.js';
import { readWorkspaceWatchdogConfig } from './workspace-config.js';
import type { WatchdogConfig } from './config-schema.js';
import type { FileSystem } from '../foundation/fs/index.js';
import type { AuditLog } from '../foundation/audit/index.js';
import {
  cloneClawsSupervisionState,
  coveredClawsSupervisionState,
  type ClawsSupervisionState,
} from './claws-observation.js';

export type MotionRestartState =
  | {
      status: 'closed';
      consecutiveAttempts: 0;
    }
  | {
      status: 'retrying';
      consecutiveAttempts: number;
      nextAttemptAt: number;
      awaitingStability: boolean;
    }
  | {
      status: 'open';
      consecutiveAttempts: number;
      openedAt: number;
    };

const CLOSED_MOTION_RESTART_STATE: MotionRestartState = {
  status: 'closed',
  consecutiveAttempts: 0,
};

let _motionRestartState: MotionRestartState = { ...CLOSED_MOTION_RESTART_STATE };

let _clawsSupervisionState: ClawsSupervisionState = coveredClawsSupervisionState();

export const clawsSupervisionStateAPI = {
  snapshot(): ClawsSupervisionState {
    return cloneClawsSupervisionState(_clawsSupervisionState);
  },
  replace(state: ClawsSupervisionState): void {
    _clawsSupervisionState = cloneClawsSupervisionState(state);
  },
  reset(): void {
    _clawsSupervisionState = coveredClawsSupervisionState();
  },
} as const;

export const motionRestartStateAPI = {
  snapshot(): MotionRestartState {
    return { ..._motionRestartState };
  },
  replace(state: MotionRestartState): void {
    _motionRestartState = { ...state };
  },
  reset(): void {
    _motionRestartState = { ...CLOSED_MOTION_RESTART_STATE };
  },
} as const;

// === Lazy cache state（封装 / 经 getter） ===

let _chestnutFs: FileSystem | null = null;
let _chestnutFsBaseDir: string | null = null;
let watchdogConfigCache: WatchdogConfig | null = null;
let _auditWriter: AuditLog | null = null;

/** 1:1 保 watchdog.ts:29-31 */
export function getChestnutDir(): string {
  return path.dirname(getWatchdogNamedSubrootDir(MOTION_CLAW_ID));
}

/**
 * Returns the absolute path to the watchdog entry script for this installation.
 * Used as the pgrep pattern to scope process operations to the current install.
 */
export function getWatchdogEntryPath(): string {
  return resolveWatchdogEntry();
}

// chestnut FileSystem lazy singleton
// 增加 baseDir 缓存校验，使测试环境在 getChestnutDir() 变化时自动重建实例
/** 1:1 保 watchdog.ts:73-80 */
export function getChestnutFs(fsFactory: (baseDir: string) => FileSystem): FileSystem {
  const baseDir = getChestnutDir();
  if (!_chestnutFs || _chestnutFsBaseDir !== baseDir) {
    _chestnutFs = fsFactory(baseDir);
    _chestnutFsBaseDir = baseDir;
  }
  return _chestnutFs;
}

// Watchdog 自家 workspace config（Phase 1289 Step C：监控参数消费自 Assembly global config
// 切换至 .chestnut/watchdog/config.yaml；lazy load on first access）
// 失败契约：missing/invalid 由 readWorkspaceWatchdogConfig throw fail-loud
//   （不回退 root YAML、不静默默认），上抛；cache 保持 null，下 tick 重试
/** 1:1 保 watchdog.ts:252-257 */
export function getWatchdogConfig(fsFactory: (baseDir: string) => FileSystem): WatchdogConfig {
  if (!watchdogConfigCache) {
    watchdogConfigCache = readWorkspaceWatchdogConfig(getChestnutFs(fsFactory));
  }
  return watchdogConfigCache;
}

/** 1:1 保 watchdog.ts:260-262 */
export function setAuditWriter(auditWriter: AuditLog | null): void {
  _auditWriter = auditWriter;
}

/** Reader for sub-file（log / state / cli）*/
export function getAuditWriter(): AuditLog | null {
  return _auditWriter;
}

/**
 * Test-only: reset all module-level state.
 */
export function _resetWatchdogContextForTest(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('_resetWatchdogContextForTest is for tests only');
  }
  // lazy caches
  _chestnutFs = null;
  _chestnutFsBaseDir = null;
  watchdogConfigCache = null;
  _auditWriter = null;
  // durable state
  _motionRestartState = { ...CLOSED_MOTION_RESTART_STATE };
  _clawsSupervisionState = coveredClawsSupervisionState();
}
