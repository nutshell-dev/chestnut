import { makeTestAgentAccess } from '../../helpers/agent-access.js';
import { createCanonicalToolManifestFromDefinitions } from '../../../src/foundation/tools/index.js';
import { prepareSubagentInput } from '../../../src/core/subagent/index.js';
import type { PrepareRetroSubagentInput } from '../../../src/core/evolution-system/retro-scheduler.js';

/** Minimal valid lower-owner preparation for Evolution scheduling tests. */
export const prepareRetroInputForTest: PrepareRetroSubagentInput = declaration => prepareSubagentInput({
      inheritedAccess: makeTestAgentAccess(),
      parentActorId: 'test-parent',
  ...declaration,
  tools: { manifest: createCanonicalToolManifestFromDefinitions([]) },
});
