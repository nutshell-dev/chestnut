/**
 * @module L6.CLI.Subagent.List
 * subagent list command
 */

import { resolveClawDir, scanSubagentResults, formatDate, formatDuration, truncateId, type SubagentKind, type SubagentStatus } from './subagent-helpers.js';
import { CliError } from '../errors.js';
import type { FileSystem } from '../../foundation/fs/index.js';

interface ListOptions {
  claw: string;
  status?: string;
  kind?: string;
  contract?: string;
  limit?: string;
  from?: string;
  to?: string;
  json?: boolean;
}

export async function subagentListCommand(deps: { fsFactory: (baseDir: string) => FileSystem }, options: ListOptions): Promise<void> {
  // phase 687 (audit T2.11): 删 outer try/catch + handleCliError、CliError 让外层 withCliErrorHandling 接（phase 916 应迁未迁）
  const clawDir = resolveClawDir(options.claw);
  const clawFs = deps.fsFactory(clawDir);
  if (!clawFs.existsSync('.')) {
    throw new CliError(`Claw "${options.claw}" does not exist`);
  }

  let entries = await scanSubagentResults(deps, clawDir);

  if (options.status) {
    const s = options.status as SubagentStatus;
    entries = entries.filter(e => e.status === s);
  }

  if (options.kind) {
    const k = options.kind as SubagentKind;
    entries = entries.filter(e => e.kind === k);
  }

  if (options.from) {
    const fromDate = new Date(options.from);
    if (Number.isNaN(fromDate.getTime())) {
      throw new CliError(`--from must be a valid date, got: ${options.from}`);
    }
    entries = entries.filter(e => e.startedAt && e.startedAt >= fromDate);
  }
  if (options.to) {
    const toDate = new Date(options.to);
    if (Number.isNaN(toDate.getTime())) {
      throw new CliError(`--to must be a valid date, got: ${options.to}`);
    }
    entries = entries.filter(e => e.startedAt && e.startedAt <= toDate);
  }

  entries.sort((a, b) => {
    const ta = a.startedAt?.getTime() ?? 0;
    const tb = b.startedAt?.getTime() ?? 0;
    return tb - ta;
  });

  const correlationIssues = entries
    .filter(e => e.kind === 'verifier' && e.contractCorrelation?.kind !== 'known')
    .map(e => ({
      id: e.id,
      reason: e.contractCorrelation?.kind === 'unknown'
        ? e.contractCorrelation.reason
        : 'contract association is unavailable',
    }));
  if (options.contract) {
    entries = entries.filter(e => e.contractCorrelation?.kind === 'known' && e.contractId === options.contract);
  }

  let limit = 20;
  if (options.limit !== undefined) {
    limit = parseInt(options.limit, 10);
    if (Number.isNaN(limit) || limit <= 0) {
      throw new CliError(`--limit must be a positive integer, got: ${options.limit}`);
    }
  }
  entries = entries.slice(0, limit);

  if (options.json) {
    const payload = {
      entries: entries.map(e => ({
        id: e.id,
        kind: e.kind,
        status: e.status,
        source: e.source,
        identity: e.identity ?? null,
        sequence: e.sequence ?? null,
        state: e.state ?? null,
        reason: e.reason ?? null,
        persistence: e.persistence ?? null,
        degraded: e.degraded ?? [],
        outcome: e.outcome ?? null,
        blockedReason: e.blockedReason ?? null,
        evidenceRef: e.evidenceRef ?? null,
        error: e.error ?? null,
        started_at: e.startedAt ? e.startedAt.toISOString() : null,
        duration_ms: e.durationMs ?? null,
        contract_id: e.contractId ?? null,
        contract_correlation: e.contractCorrelation
          ? e.contractCorrelation.kind === 'known'
            ? { kind: e.contractCorrelation.kind, source: e.contractCorrelation.source }
            : { kind: e.contractCorrelation.kind, reason: e.contractCorrelation.reason }
          : null,
      })),
      total: entries.length,
      filters: {
        claw: options.claw,
        status: options.status as SubagentStatus | undefined,
        kind: options.kind as SubagentKind | undefined,
        contract: options.contract,
        from: options.from,
        to: options.to,
        limit,
      },
      as_of: new Date().toISOString(),
      incomplete: options.contract !== undefined && correlationIssues.length > 0,
      correlation_issues: options.contract !== undefined ? correlationIssues : [],
    };
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  if (entries.length === 0) {
    console.log('No subagent entries found.');
  } else {
    console.log(`${'ID'.padEnd(36)} ${'KIND'.padEnd(14)} ${'STATUS'.padEnd(10)} ${'STARTED'.padEnd(19)} ${'DURATION'.padEnd(8)}`);
    console.log('─'.repeat(92));

    for (const e of entries) {
      const id = truncateId(e.id, 36);
      const kind = e.kind;
      const status = e.status;
      const started = e.startedAt ? formatDate(e.startedAt) : '-';
      const duration = e.durationMs !== undefined ? formatDuration(e.durationMs) : '-';
      console.log(`${id.padEnd(36)} ${kind.padEnd(14)} ${status.padEnd(10)} ${started.padEnd(19)} ${duration.padEnd(8)}`);
    }

    console.log('─'.repeat(92));
    for (const e of entries) {
      if (e.status === 'blocked') {
        console.log(`Blocked: ${e.id}: ${e.blockedReason ?? 'execution context recovery is blocked'}${e.evidenceRef ? ` (evidence: ${e.evidenceRef})` : ''}`);
      }
    }
    console.log(`\nTotal: ${entries.length} entries`);
  }
  for (const issue of correlationIssues) {
    console.log(`Contract correlation unknown: ${issue.id}: ${issue.reason}`);
  }
  if (options.contract !== undefined && correlationIssues.length > 0) {
    console.log('Warning: contract-filtered results may be incomplete.');
  }
}
