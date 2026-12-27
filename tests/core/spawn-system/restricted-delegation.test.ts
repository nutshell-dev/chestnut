import { describe, expect, it, vi } from 'vitest';
import {
  applyRestrictedOverrides,
  createToolRegistry,
} from '../../../src/foundation/tools/index.js';
import { SubagentExecutionRunner } from '../../../src/core/subagent/index.js';
import {
  fixedText,
  InheritedAccessFixture,
} from '../../helpers/inherited-access-fixture.js';

describe('spawn restricted delegation', () => {
  it('applies the declared restriction and still allows synchronous spawn', async () => {
    const fixture = await InheritedAccessFixture.create({ ordinary: false });
    try {
      const root = await fixture.root('motion');
      const submitted = vi.spyOn(root.taskSystem, 'schedule');
      const started = vi.spyOn(SubagentExecutionRunner.prototype, 'start');
      const target = createToolRegistry();
      applyRestrictedOverrides(target, root.registry);
      const tool = target.get('spawn');
      if (!tool) throw new Error('missing restricted spawn');
      // @verifies SpawnSystem-RESTRICTED-TOOL
      // @verifies SpawnSystem-REJECT-ASYNC
      for (const args of [{ intent: 'implicit' }, { intent: 'explicit', async: true }]) {
        const result = await tool.execute(args, root.ctx);
        expect(result).toMatchObject({ success: false, error: 'shadow_async_spawn_rejected' });
        expect(result.metadata?.taskId).toBeUndefined();
        expect(submitted).not.toHaveBeenCalled();
        expect(started).not.toHaveBeenCalled();
      }

      // @verifies SpawnSystem-ALLOW-SYNC
      const tag = 'restricted-sync';
      fixture.network.script(tag, [fixedText('sync reply')]);
      const result = await tool.execute({ intent: 'E2E:' + tag, async: false }, root.ctx);
      expect(result).toMatchObject({ success: true, content: 'sync reply' });
      expect(started).toHaveBeenCalledOnce();
      expect(submitted).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await fixture.dispose();
    }
  });
});
