/**
 * @module L4.ClawTopology.AgentAccess
 * Verifies an agent subject against its canonical on-disk owner location.
 */

import { hostPath } from '../../foundation/fs/index.js';
import { sha256Hex } from '../../foundation/node-utils/index.js';
import { makeClawId } from '../../foundation/claw-identity/index.js';
import { PathGuardError, type FileSystem } from '../../foundation/fs/index.js';
import {
  decodeAgentAccessBinding,
  sameAgentAccess,
  type AgentAccessBinding,
} from '../../foundation/tools/index.js';
import { describeRelativeClawOwnerLocation, isMotionClawLocation } from './location.js';

export interface DescribeAgentAccessOwnerInput {
  readonly chestnutRoot: string;
  readonly clawId: string;
  readonly clawDir: string;
  readonly fs: Pick<FileSystem, 'realpathSync'>;
}

export interface AgentAccessOwnerDescription {
  readonly subject: string;
  readonly canonicalRoot: string;
  readonly canonicalOwner: string;
  readonly topologyRevision: string;
}

/** Construction-time broadcast capability bound to the complete effective access. */
export interface BroadcastGrant {
  readonly access: AgentAccessBinding;
}

const ISSUED_BROADCAST_GRANTS = new WeakSet<BroadcastGrant>();

/** Issue an immutable broadcast capability only for the Motion effective subject. */
export function issueBroadcastGrant(access: AgentAccessBinding): BroadcastGrant {
  const boundAccess = decodeAgentAccessBinding(access);
  if (!isMotionClawLocation(describeRelativeClawOwnerLocation(makeClawId(boundAccess.subject)))) {
    throw new Error(`issueBroadcastGrant: subject ${JSON.stringify(boundAccess.subject)} is not Motion`);
  }
  const grant = Object.freeze({ access: boundAccess });
  ISSUED_BROADCAST_GRANTS.add(grant);
  return grant;
}

/** Re-verify both grant provenance and the caller's complete effective access. */
export function allowsBroadcast(grant: BroadcastGrant, access: AgentAccessBinding): boolean {
  return ISSUED_BROADCAST_GRANTS.has(grant) && sameAgentAccess(grant.access, access);
}

/**
 * Internal canonical description of the topology rules consumed by the current
 * owner. Algorithm changes must increment semanticsVersion and update relation tests.
 */
const TOPOLOGY_POLICY = {
  semanticsVersion: 1,
  subjectClassification: {
    root: 'root-owner',
    ordinary: 'named-claw',
  },
  motionAdmission: {
    rootAgent: true,
    ordinaryAgent: false,
  },
  ordinaryCrossClaw: 'mutual',
  broadcast: {
    operation: 'search',
    caller: 'root-only',
    targets: 'ordinary-claws',
  },
} as const;

const TOPOLOGY_REVISION = sha256Hex(JSON.stringify(TOPOLOGY_POLICY));

function canonicalHostPath(
  fs: Pick<FileSystem, 'realpathSync'>,
  absolutePath: string,
  rootRelativePath: string,
): string {
  try {
    return hostPath.resolveFrom(fs.realpathSync(absolutePath));
  } catch (error) {
    if (!(error instanceof PathGuardError) || !hostPath.isAbsolute(absolutePath)) throw error;
    // NodeFileSystem accepts root-relative paths; retry only its absolute-path guard.
    return hostPath.resolveFrom(fs.realpathSync(rootRelativePath));
  }
}

export function describeAgentAccessOwner(
  input: DescribeAgentAccessOwnerInput,
): AgentAccessOwnerDescription {
  const clawId = makeClawId(input.clawId);
  const canonicalRoot = canonicalHostPath(input.fs, input.chestnutRoot, '.');
  const canonicalOwner = canonicalHostPath(
    input.fs,
    input.clawDir,
    hostPath.relative(input.chestnutRoot, input.clawDir) || '.',
  );
  const ownerRelative = describeRelativeClawOwnerLocation(clawId).clawDir;
  const expectedOwner = hostPath.resolveFrom(canonicalRoot, ownerRelative);

  if (canonicalOwner !== expectedOwner) {
    throw new Error(
      `describeAgentAccessOwner: subject ${JSON.stringify(clawId)} owner mismatch: ` +
      `expected ${JSON.stringify(expectedOwner)}, got ${JSON.stringify(canonicalOwner)}`,
    );
  }

  return Object.freeze({
    subject: clawId,
    canonicalRoot,
    canonicalOwner,
    topologyRevision: TOPOLOGY_REVISION,
  });
}
