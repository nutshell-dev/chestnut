import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { resolveSkillPoolBinding } from '../../../src/foundation/skill-system/index.js';

describe('Phase 2336 Step F-1: SkillPoolBinding', () => {
  it('resolves the existing dispatch pool path triplet from the owner-supplied repository name', () => {
    const clawspaceDir = path.join('instance', 'motion', 'clawspace');

    expect(resolveSkillPoolBinding({
      clawspaceDir,
      repositoryDirName: 'dispatch-skills',
    })).toEqual({
      repositoryDir: path.join(clawspaceDir, 'dispatch-skills'),
      workspaceParent: path.join(clawspaceDir, '.dispatch-workspaces'),
      stateDir: path.join(clawspaceDir, '.dispatch-version-state'),
      routingDir: path.join(clawspaceDir, '.dispatch-pool-routing'),
    });
  });
});
