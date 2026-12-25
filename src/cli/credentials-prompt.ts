/**
 * credentials-prompt - 交互输入 API key 的呈现外壳。
 *
 * 引用与存储决策归 L4 LLMConfiguration；本模块只保留 console、hooks 与
 * CliError 映射。配置只保存 `${REF}`，secret 仍由 workspace owner 管理。
 */

import type { FileSystem } from '../foundation/fs/index.js';
import { getCliChestnutRoot } from './instance-root.js';
import {
  deriveCredentialRef,
  isCredentialsError,
  storeCredentialInput,
} from '../core/llm-configuration/index.js';
import { createAuthenticationSetup } from '../core/llm-configuration/setup.js';
import { CliError } from './errors.js';

export interface StoreKeyContext {
  /** preset 携带的环境变量名（如 ANTHROPIC_API_KEY）——优先作为 ref。 */
  envVar?: string;
  /** 无 preset envVar 时的派生种子（label / preset id / format id）。 */
  seed?: string;
  /** 'error' 时同名进程环境遮蔽 loud；缺省/'fallback' 保持静默回退。 */
  onShadowedEnv?: 'fallback' | 'error';
}

/** setup 向导记录新建条目，以便失败/取消时按原值清理。 */
export interface StoreKeyHooks {
  onStored?(ref: string, info: { created: boolean; value: string }): void;
  /** Machine adapters keep stdout reserved for their versioned protocol. */
  silent?: boolean;
}

/** 把用户输入转为配置引用，并呈现 L4 返回的存储事实。 */
export async function storeKeyAsCredential(
  deps: { fsFactory: (baseDir: string) => FileSystem },
  input: string,
  ctx: StoreKeyContext,
  hooks?: StoreKeyHooks,
): Promise<string> {
  const trimmed = input.trim();
  const ref = ctx.envVar ?? deriveCredentialRef(ctx.seed ?? 'primary');
  const authentication = createAuthenticationSetup({ fsFactory: deps.fsFactory, chestnutRoot: getCliChestnutRoot(), env: process.env });
  try {
    const result = await storeCredentialInput(
      authentication,
      trimmed,
      ref,
      ctx.onShadowedEnv ?? 'fallback',
    );
    if (result.kind === 'reference') return result.reference;
    if (result.kind === 'stored') {
      if (!hooks?.silent) console.log('✓ API key received; validating configuration.');
      hooks?.onStored?.(ref, { created: result.created, value: trimmed });
    } else {
      if (!hooks?.silent) console.log('✓ Will read the API key from the process environment at runtime');
      hooks?.onStored?.(ref, { created: false, value: trimmed });
    }
    return result.reference;
  } catch (err) {
    if (ctx.onShadowedEnv === 'error' && isCredentialsError(err) && err.code === 'shadowed_by_env') {
      throw new CliError(
        'A matching process environment credential prevents storing the key you typed. ' +
        'Unset the environment variable and retry.',
      );
    }
    throw err;
  }
}
