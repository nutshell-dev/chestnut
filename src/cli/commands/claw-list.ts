/**
 * @module L6.CLI.Claw.List
 * List all claws + status
 */

import * as path from 'path';
import { getCliChestnutRoot } from '../instance-root.js';

import { CLAWS_DIR } from '../../foundation/claw-identity/index.js';
import {
  createClawTopology,
  MOTION_CLAW_ID,
  resolveClawDaemonDir,
  resolveClawLocation,
} from '../../core/claw-topology/index.js';
import { actionAuditFor } from '../action-scope.js';
import { createProcessManagerForCLI, describeLiveness } from '../../foundation/process-manager/index.js';
import { makeClawId } from '../../foundation/claw-identity/index.js';
import { isFileNotFound, type FileSystem } from '../../foundation/fs/index.js';
import { formatErr } from '../../foundation/node-utils/index.js';
import {
  getLatestContractStats,
  listActiveContracts,
  CONTRACT_ACTIVE_DIR,
  CONTRACT_YAML_FILE,
} from '../../core/contract/index.js';
import { listArchiveContractLocations, archiveContainerDir } from '../../core/contract/index.js';
import type { ContractSubtaskStats } from '../../core/contract/index.js';
import { CONFIG_YAML_FILE } from '../../foundation/claw-identity/index.js';
import { getLastActiveMs } from './claw-shared.js';
import { listOutboxPendingSync } from '../../foundation/messaging/index.js';
import type { ClawCommandDeps } from './claw-command-deps.js';
import { getCapturedCliMotionAccess } from '../motion-cli-guard.js';

/** claw-list title console 显示截断 cap（防 list 行过长）*/
const CLAW_TITLE_DISPLAY_CHARS = 28;

/** Tri-state field value: present value, missing, or I/O error. */
type FieldValue = { kind: 'value'; text: string } | { kind: 'missing' } | { kind: 'error'; reason: string };

function formatField(value: FieldValue): string {
  if (value.kind === 'value') return value.text;
  if (value.kind === 'missing') return '-';
  return 'err';
}

/**
 * List all Claws and their status
 */
/** Internal claw entry populated for list rendering. */
interface ClawEntry {
  name: string;
  status: 'running' | 'stopped' | 'unknown';
  pid?: number | 'spawning';
  pidError?: string;
  lastActiveIso: string | null;
  contract: string;
  contractError?: string;
  outbox: number;
  lastActive: string;
  lastContract: string;
  lastContractError?: string;
}

export async function listCommand(deps: ClawCommandDeps, opts?: { json?: boolean; summary?: boolean }): Promise<void> {
  deps.rootConfig.loadGlobal();

  const baseDir = getCliChestnutRoot();

  const processManager = createProcessManagerForCLI({ ...deps, baseDir });
  const systemAudit = actionAuditFor(baseDir, deps);

  // Helper: check contract status
  function getContractStatus(clawFs: FileSystem): FieldValue {
    try {
      const entries = clawFs.listSync(CONTRACT_ACTIVE_DIR, { includeDirs: true });
      return entries.some(e => e.isDirectory)
        ? { kind: 'value', text: 'active' }
        : { kind: 'missing' };
    } catch (err) {
      if (isFileNotFound(err)) return { kind: 'missing' };
      return { kind: 'error', reason: formatErr(err) };
    }
  }

  // Helper: count unread outbox messages
  // phase 746: use Messaging lightweight query helper
  // phase 934: helper returns Result; -1 marks I/O error
  function getOutboxCount(clawFs: FileSystem): number {
    const r = listOutboxPendingSync(clawFs, '.');
    return r.ok ? r.value.length : -1;
  }

  async function formatLastActiveMs(clawFs: FileSystem): Promise<number | undefined> {
    return await getLastActiveMs(clawFs, systemAudit);
  }

  // Helper: get latest contract title (active > most recent archive)
  // phase 1454 Step B: active scan migrated to listActiveContracts public query API
  // (phase 744). Semantics notes:
  // - sorted by contractId (lexical = creation order); [0] = latest active
  // - title '' (contract.yaml unreadable / no title match) maps to missing
  // - API swallows listSync I/O errors (TOCTOU) as empty array → falls through
  //   to archive scan; the former non-ENOENT error view is no longer reachable
  //   for the active scan (plan §7 accepted drift)
  function getLatestContractTitle(clawFs: FileSystem): FieldValue {
    const actives = listActiveContracts(clawFs, '.');
    if (actives.length > 0) {
      const title = actives[0].title;
      if (title === '') return { kind: 'missing' };
      return { kind: 'value', text: title.slice(0, CLAW_TITLE_DISPLAY_CHARS) };
    }
    // No active contract: fall through to archive scan.

    try {
      // phase 1127 Step C: read across current archive state subdirs + legacy flat.
      let latest: { mtime: number; title: string } | null = null;
      for (const entry of listArchiveContractLocations({ fs: clawFs, archiveDir: archiveContainerDir() })) {
        const relYamlPath = path.join(entry.contractRoot, CONTRACT_YAML_FILE);
        try {
          const stat = clawFs.statSync(relYamlPath);
          if (latest && stat.mtime.getTime() <= latest.mtime) continue;
          const content = clawFs.readSync(relYamlPath);
          const match = content.match(/^title:\s*["']?(.+?)["']?\s*$/m);
          if (!match) continue;
          latest = { mtime: stat.mtime.getTime(), title: match[1].slice(0, CLAW_TITLE_DISPLAY_CHARS) };
        } catch (err) {
          if (isFileNotFound(err)) continue;
          return { kind: 'error', reason: `archive contract scan failed: ${formatErr(err)}` };
        }
      }
      if (latest) return { kind: 'value', text: latest.title };
      return { kind: 'missing' };
    } catch (err) {
      return { kind: 'error', reason: `archive contract scan failed: ${formatErr(err)}` };
    }
  }

  async function readPidField(clawName: string): Promise<FieldValue> {
    const daemonDir = resolveClawDaemonDir(getCliChestnutRoot(), makeClawId(clawName), getCapturedCliMotionAccess('read'));
    try {
      const spawning = processManager.inspectSpawning(daemonDir);
      if (spawning.status === 'ok') {
        return { kind: 'value', text: 'spawning' };
      }
      if (spawning.status === 'malformed') {
        return { kind: 'error', reason: 'malformed spawning generation' };
      }
      // phase 1773: 穷举 discriminant；probe_unavailable/malformed 不伪装 alive/pid
      const liveness = processManager.liveness(daemonDir);
      switch (liveness.kind) {
        case 'alive':
          return { kind: 'value', text: String(liveness.pid) };
        case 'absent':
          return liveness.reason === 'missing_active'
            ? { kind: 'missing' }
            : { kind: 'error', reason: describeLiveness(liveness) };
        default:
          return { kind: 'error', reason: describeLiveness(liveness) };
      }
    } catch (err) {
      return { kind: 'error', reason: formatErr(err) };
    }
  }

  // phase 687 (audit T2.11): 删 outer try/catch + handleCliError、外层 clawCommand (cli/index.ts:139) 已包 withCliErrorHandling
  const baseDirFs = deps.fsFactory(baseDir);
  // phase 1986 Step F：枚举归 ClawTopology（[motion, ...valid claws]）；
  // motionDir 传相对名，topology 内部 path.join(chestnutRoot, motionDir)。
  const topology = createClawTopology({
    fs: baseDirFs,
    chestnutRoot: baseDir,
    motionDir: MOTION_CLAW_ID,
  });
  // Listing is read-only: an absent container means an empty catalog, not an
  // instruction to create filesystem state. claws/ 容器缺失是合法空 catalog；
  // motion 仍可由自身布局表达。
  const entries = baseDirFs.existsSync(CLAWS_DIR)
    ? topology.enumerate()
    : [MOTION_CLAW_ID];
  const claws: ClawEntry[] = [];
  const diagnostics: { claw: string; field: string; reason: string }[] = [];

  for (const entry of entries) {
    const isMotion = entry === MOTION_CLAW_ID;
    const clawFs = deps.fsFactory(resolveClawLocation(getCliChestnutRoot(), 
      makeClawId(entry),
      getCapturedCliMotionAccess('read'),
    ).clawDir);
    // motion 以 <root>/motion 布局存在为依据；普通 claw 维持「已发布 = config.yaml」。
    if (isMotion ? !clawFs.existsSync('.') : !clawFs.existsSync(CONFIG_YAML_FILE)) {
      continue;
    }
    {
      const liveness = processManager.liveness(resolveClawDaemonDir(getCliChestnutRoot(), 
        makeClawId(entry),
        getCapturedCliMotionAccess('read'),
      ));
      const status: ClawEntry['status'] = liveness.kind === 'alive'
        ? 'running'
        : liveness.kind === 'dead' || liveness.kind === 'absent' ? 'stopped' : 'unknown';

      const contractField = getContractStatus(clawFs);
      const lastContractField = getLatestContractTitle(clawFs);
      const pidField = await readPidField(entry);

      if (contractField.kind === 'error') diagnostics.push({ claw: entry, field: 'contract', reason: contractField.reason });
      if (lastContractField.kind === 'error') diagnostics.push({ claw: entry, field: 'lastContract', reason: lastContractField.reason });
      if (pidField.kind === 'error') diagnostics.push({ claw: entry, field: 'pid', reason: pidField.reason });

      let pid: number | 'spawning' | undefined;
      if (pidField.kind === 'value') {
        pid = pidField.text === 'spawning' ? 'spawning' : Number(pidField.text);
      }

      const lastMs = await formatLastActiveMs(clawFs);
      let lastActive = '-';
      if (lastMs !== undefined) {
        const age = Date.now() - lastMs;
        const mins = Math.floor(age / 60000);
        if (mins < 1) lastActive = '<1m';
        else if (mins < 60) lastActive = `${mins}m`;
        else lastActive = `${Math.floor(mins / 60)}h`;
      }

      claws.push({
        name: entry,
        status,
        pid,
        pidError: pidField.kind === 'error' ? pidField.reason : undefined,
        contract: formatField(contractField),
        contractError: contractField.kind === 'error' ? contractField.reason : undefined,
        outbox: getOutboxCount(clawFs),
        lastActive,
        lastActiveIso: lastMs !== undefined ? new Date(lastMs).toISOString() : null,
        lastContract: formatField(lastContractField),
        lastContractError: lastContractField.kind === 'error' ? lastContractField.reason : undefined,
      });
    }
  }

  function printDiagnostics(): void {
    if (diagnostics.length === 0) return;
    console.error('\nDiagnostics:');
    for (const d of diagnostics) {
      console.error(`  [${d.claw}/${d.field}] ${d.reason}`);
    }
  }

  if (opts?.summary) {
    if (claws.length === 0) {
      console.log('No claws found. Create one with: chestnut claw <name> create');
      return;
    }
    const summaries: string[] = [];
    for (const claw of claws) {
      const stats = getLatestContractStats(clawFsForClaw(claw.name), '.');
      summaries.push(formatClawSummary(claw, stats));
    }
    console.log(summaries.join('\n\n'));
    printDiagnostics();
    return;
  }

  // Helper: get a FileSystem scoped to a specific claw directory
  function clawFsForClaw(name: string): FileSystem {
    return deps.fsFactory(resolveClawLocation(getCliChestnutRoot(), 
      makeClawId(name),
      getCapturedCliMotionAccess('read'),
    ).clawDir);
  }

  if (opts?.json) {
    const payload = {
      claws: claws.map(c => ({
        name: c.name,
        status: c.status,
        pid: c.pid ?? null,
        contract: c.contract,
        outbox: c.outbox,
        last_active: c.lastActiveIso,
        last_contract: c.lastContract,
      })),
      total: claws.length,
      running_count: claws.filter(c => c.status === 'running').length,
      as_of: new Date().toISOString(),
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (claws.length === 0) {
    console.log('No claws found. Create one with: chestnut claw <name> create');
    return;
  }

  console.log('\nClaw List:');
  console.log('─'.repeat(112));
  console.log(`${'Name'.padEnd(20)} ${'Status'.padEnd(12)} ${'PID'.padEnd(10)} ${'Contract'.padEnd(10)} ${'Outbox'.padEnd(8)} ${'LastActive'.padEnd(10)} ${'Last Contract'.padEnd(30)}`);
  console.log('─'.repeat(112));

  for (const claw of claws) {
    const statusIcon = claw.status === 'running'
      ? '[running]'
      : claw.status === 'stopped' ? '[stopped]' : '[unknown]';
    const pidStr = claw.pidError ? 'err' : (claw.pid !== undefined ? String(claw.pid) : '-');
    console.log(`${claw.name.padEnd(20)} ${statusIcon.padEnd(12)} ${pidStr.padEnd(10)} ${claw.contract.padEnd(10)} ${String(claw.outbox).padEnd(8)} ${claw.lastActive.padEnd(10)} ${claw.lastContract.padEnd(30)}`);
  }

  console.log('─'.repeat(112));
  console.log(`\nTotal: ${claws.length} claws (${claws.filter(c => c.status === 'running').length} running)\n`);
  printDiagnostics();
}

/** Exported for unit testing; not part of the public CLI surface. */
export function formatClawSummary(claw: ClawEntry, stats: ContractSubtaskStats | null): string {
  const lines: string[] = [];
  lines.push(claw.name);

  const running = claw.status === 'running';
  const age = claw.lastActive;
  const ageMs = claw.lastActiveIso ? Date.now() - new Date(claw.lastActiveIso).getTime() : Infinity;
  const pid = claw.pidError ? 'PID: err' : (claw.pid !== undefined ? `PID: ${claw.pid}` : 'PID: none');

  let daemonLine: string;
  if (claw.status === 'unknown') {
    daemonLine = `unknown · ${pid}`;
  } else if (running) {
    if (ageMs < 5 * 60_000) {
      daemonLine = `running · last active ${age} ago · ${pid}`;
    } else {
      daemonLine = `running · last active ${age} ago (⚠ stalled) · ${pid}`;
    }
  } else {
    if (ageMs === Infinity) {
      daemonLine = `stopped · last active never · ${pid}`;
    } else if (ageMs < 5 * 60_000) {
      daemonLine = `stopped · just stopped · ${pid}`;
    } else {
      daemonLine = `stopped · last active ${age} ago · ${pid}`;
    }
  }
  lines.push(`  daemon: ${daemonLine}`);

  if (claw.contract === 'active') {
    if (running) {
      lines.push(`  current: working on "${stats?.title ?? '(unknown)'}"`);
    } else if (claw.status === 'stopped') {
      const activeTitle = stats?.title ?? '(unknown)';
      lines.push(`  current: ⚠ has active contract "${activeTitle}" but daemon is stopped — needs restart`);
    } else {
      const activeTitle = stats?.title ?? '(unknown)';
      lines.push(`  current: has active contract "${activeTitle}" · daemon status unknown`);
    }
  } else {
    if (stats === null) {
      lines.push('  current: no contract history — fresh claw');
    } else {
      lines.push('  current: idle');
    }
  }

  if (stats && stats.total > 0) {
    const title = stats.title.slice(0, 60);
    let quality: string;
    if (stats.abandoned > 0) {
      quality = `${stats.passed} passed, ${stats.forceAccepted} force-accepted, ${stats.abandoned} abandoned`;
    } else if (stats.forceAccepted === 0) {
      quality = 'all passed first attempt';
    } else if (stats.passed === 0) {
      quality = '⚠ all force-accepted (retry limit reached)';
    } else {
      quality = `${stats.passed} passed, ⚠ ${stats.forceAccepted} force-accepted (retry limit reached)`;
    }
    lines.push(`  last completed: "${title}" · completed`);
    lines.push(`    ${stats.total} subtasks — ${quality}`);
  }

  if (claw.outbox > 0) {
    lines.push(`  ⚠ ${claw.outbox} undelivered outbox messages`);
  }

  return lines.join('\n');
}
