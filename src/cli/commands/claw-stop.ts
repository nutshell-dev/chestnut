/**
 * @module L6.CLI.Claw.Stop
 * Stop the Claw daemon process
 *
 * Phase 2280 C02: the user's stop intent is committed to the PM owner first;
 * termination is then restricted to the exact generation and intent revision
 * observed in that commit. The CLI no longer writes clean-stop markers.
 */

import { CliError } from '../errors.js';
import { getCliChestnutRoot } from '../instance-root.js';

import { createProcessManagerForCLI } from '../../foundation/process-manager/index.js';
import { assertPublishedClaw } from './claw-target.js';
import { resolveClawDaemonDir } from '../../core/claw-topology/index.js';
import type { AuditLog } from '../../foundation/audit/index.js';
import { CLI_AUDIT_EVENTS } from '../audit-events.js';

import type { ClawCommandDeps } from './claw-command-deps.js';
import { getCapturedCliMotionAccess } from '../motion-cli-guard.js';

export async function stopCommand(deps: ClawCommandDeps, name: string, extraDeps?: { audit?: AuditLog }): Promise<void> {
  const audit = extraDeps?.audit;

  const target = assertPublishedClaw(deps, name);

  const processManager = createProcessManagerForCLI({ ...deps, baseDir: getCliChestnutRoot() });
  const daemonDir = resolveClawDaemonDir(getCliChestnutRoot(), 
    target.clawId,
    getCapturedCliMotionAccess('stop'),
    'stop',
  );

  console.log(`Stopping Claw "${name}"...`);

  const intent = await processManager.requestRunMode(daemonDir, 'stopped');
  if (intent.kind !== 'committed') {
    audit?.write(
      CLI_AUDIT_EVENTS.CLAW_STOP,
      `name=${name}`,
      `status=intent_${intent.kind}`,
      `evidence=${intent.evidenceId}`,
    );
    throw new CliError(
      `Failed to commit stopped intent for Claw "${name}" (${intent.kind}: ${intent.evidenceId})`,
      { code: 1 },
    );
  }

  const outcome = intent.targetGenerationId === null
    ? { kind: 'not_running' as const }
    : await processManager.stopGeneration(daemonDir, {
        expectedGeneration: intent.targetGenerationId,
        expectedIntentRevision: intent.intent.revision,
        cause: 'requested_stop',
      });

  if (outcome.kind === 'stopped') {
    audit?.write(CLI_AUDIT_EVENTS.CLAW_STOP, `name=${name}`, 'status=success');
    console.log(`✓ Stopped Claw "${name}"`);
    return;
  }
  if (outcome.kind === 'intent_recorded') {
    audit?.write(CLI_AUDIT_EVENTS.CLAW_STOP, `name=${name}`, 'status=intent_recorded');
    console.log(`Claw "${name}" stop intent recorded; daemon exit not confirmed`);
    return;
  }
  if (outcome.kind === 'not_running') {
    audit?.write(CLI_AUDIT_EVENTS.CLAW_STOP, `name=${name}`, 'status=not_running');
    console.log(`Claw "${name}" is not running`);
    return;
  }
  audit?.write(
    CLI_AUDIT_EVENTS.CLAW_STOP,
    `name=${name}`,
    'status=failed',
    'stopped_intent=committed',
    `stage=${outcome.stage}`,
    `reason=${outcome.reason}`,
  );
  throw new CliError(
    `Failed to stop Claw "${name}" (intent committed as stopped; process not exited; ` +
    `stage=${outcome.stage}: ${outcome.reason})`,
    { code: 1, cause: outcome.error instanceof Error ? outcome.error : undefined },
  );
}
