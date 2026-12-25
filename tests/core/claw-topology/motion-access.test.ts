import { describe, expect, it } from 'vitest';
import { getChestnutRoot } from '../../helpers/instance-root.js';

import {
  AgentAccessMismatchError,
  createCapturedAgentMotionAccess,
  createInternalSystemMotionAccess,
  createUserMotionAccess,
  MotionAccessDeniedError,
  requireMotionAccess,
  type MotionOperation,
} from '../../../src/core/claw-topology/motion-access.js';
import { MOTION_CLAW_ID } from '../../../src/core/claw-topology/motion-claw-id.js';
import { resolveClawLocation } from '../../../src/core/claw-topology/location.js';
import { resolveClawDaemonDir } from '../../../src/core/claw-topology/daemon-dir.js';
import { makeClawId } from '../../../src/foundation/claw-identity/index.js';
import { makeTestAgentAccess } from '../../helpers/agent-access.js';

const OPERATIONS: readonly MotionOperation[] = [
  'read', 'configure', 'start', 'stop', 'dispatch', 'audit',
];

function identity(subject: string, actorId = 'task-actor-123') {
  const access = makeTestAgentAccess({ subject });
  return { actorId, access };
}

describe('Motion access capability', () => {
  it.each(OPERATIONS)('allows user, Motion-effective agent and internal system for %s', (operation) => {
    const motionIdentity = identity(MOTION_CLAW_ID);
    for (const capability of [
      createUserMotionAccess(operation),
      createCapturedAgentMotionAccess(motionIdentity, motionIdentity.access, operation),
      createInternalSystemMotionAccess(operation),
    ]) {
      expect(() => requireMotionAccess(capability, operation)).not.toThrow();
    }
  });

  it.each(OPERATIONS)('rejects ordinary effective subjects and forged system identities for %s', (operation) => {
    for (const actor of ['alice', 'task-123', '', 'system']) {
      const invocation = identity(actor === 'system' ? 'system' : 'alice', actor);
      const capability = createCapturedAgentMotionAccess(invocation, invocation.access, operation);
      expect(() => requireMotionAccess(capability, operation, 'test/command'))
        .toThrowError(expect.objectContaining({
          name: 'MotionAccessDeniedError',
          callerKind: 'agent',
          operation,
          commandName: 'test/command',
        }));
    }
  });

  it('retains the real actor separately from the Motion effective subject', () => {
    const invocation = identity(MOTION_CLAW_ID, 'real-subagent-task');
    const capability = createCapturedAgentMotionAccess(invocation, invocation.access, 'read');
    expect(capability.caller).toEqual({
      kind: 'motion-agent',
      agentId: MOTION_CLAW_ID,
      actorId: 'real-subagent-task',
    });
    expect(capability.caller).not.toMatchObject({ actorId: MOTION_CLAW_ID });
  });

  it('re-checks every binding field before issuing an agent capability', () => {
    const invocation = identity(MOTION_CLAW_ID);
    for (const access of [
      makeTestAgentAccess({ subject: 'alice' }),
      makeTestAgentAccess({ subject: MOTION_CLAW_ID, scope: 'c'.repeat(64) }),
      makeTestAgentAccess({ subject: MOTION_CLAW_ID, policyRevision: 'd'.repeat(64) }),
    ]) {
      expect(() => createCapturedAgentMotionAccess(invocation, access, 'read'))
        .toThrowError(expect.objectContaining({
          name: 'AgentAccessMismatchError',
          actorId: invocation.actorId,
          operation: 'read',
        }));
    }
    expect(() => createCapturedAgentMotionAccess(
      { ...invocation, access: { ...invocation.access, schema_version: 2 } as never },
      invocation.access,
      'read',
    )).toThrowError(AgentAccessMismatchError);
  });

  it('rejects a forged structural system capability', () => {
    const forged = {
      caller: { kind: 'system', source: 'internal' },
      operation: 'read',
      evidence: 'internal-system',
    } as const;
    expect(() => requireMotionAccess(forged, 'read')).toThrowError(
      expect.objectContaining({ callerKind: 'system' }),
    );
  });

  it('rejects operation mismatch before allowing an otherwise privileged caller', () => {
    expect(() => requireMotionAccess(createInternalSystemMotionAccess('start'), 'stop', 'watchdog/stop'))
      .toThrowError(expect.objectContaining({
        callerKind: 'system',
        operation: 'stop',
        commandName: 'watchdog/stop',
      }));
  });

  it('does not expose agent actor contents in denial errors', () => {
    const invocation = identity('alice', 'secret-token-value');
    const capability = createCapturedAgentMotionAccess(invocation, invocation.access, 'read');
    let thrown: unknown;
    try {
      requireMotionAccess(capability, 'read');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MotionAccessDeniedError);
    expect((thrown as Error).message).not.toContain('secret-token-value');
  });

  it('direct Motion resolvers require capability', () => {
    expect(() => resolveClawLocation(getChestnutRoot(), MOTION_CLAW_ID)).toThrowError(MotionAccessDeniedError);
    expect(() => resolveClawDaemonDir(getChestnutRoot(), MOTION_CLAW_ID)).toThrowError(MotionAccessDeniedError);
    expect(resolveClawLocation(getChestnutRoot(), MOTION_CLAW_ID, createUserMotionAccess('read')).kind).toBe('motion');
    expect(resolveClawDaemonDir(getChestnutRoot(), MOTION_CLAW_ID, createUserMotionAccess('read')))
      .toContain(MOTION_CLAW_ID);
  });

  it('direct resolver validates the requested operation', () => {
    expect(() => resolveClawLocation(
      getChestnutRoot(), MOTION_CLAW_ID,
      createUserMotionAccess('read'),
      'configure',
    )).toThrowError(expect.objectContaining({ operation: 'configure' }));
  });

  it('ordinary claw topology remains capability-free', () => {
    expect(resolveClawLocation(getChestnutRoot(), makeClawId('ordinary')).kind).toBe('claw');
  });
});
