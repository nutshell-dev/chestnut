/**
 * Phase 1926 Step D：pi-ai provider 登录/登出运行缝（CLI 唯一入口）。
 *
 * `Models.login` 是 pi-ai 唯一受支持的登录入口（OAuth device_code / auth_url /
 * manual_code 与 api_key 交互流）；凭证由 pi-ai 自动经 CredentialStore 持久化——
 * 本仓桥接到workspace Credentials owner（见 pi-ai-credentials.ts），secret 不进
 * YAML/audit/log。调用方只传显式 AuthenticationSetupCapability；本函数内部
 * 组合固定 raw store，不持任何全局状态。
 *
 * 本模块独立成缝：`config provider login/logout` 与 init OAuth 引导共用；
 * 测试 mock 本模块即可覆盖 CLI 编排（不 mock pi-ai 本身）。
 */

import * as readline from 'readline';
import { llmProviderCredentialRuntime } from '../foundation/llm-provider/index.js';
import type { AuthenticationSetupCapability } from '../core/llm-configuration/setup.js';
import { CliError } from './errors.js';
import { passwordQuestion } from './utils/password-prompt.js';

const {
  listProviderLoginTypes,
  loginProvider,
  logoutProvider,
  ProviderAuthError,
} = llmProviderCredentialRuntime;

export type ProviderLoginType = llmProviderCredentialRuntime.ProviderLoginType;
type ProviderAuthInteraction = llmProviderCredentialRuntime.ProviderAuthInteraction;

function rethrowAuthError(error: unknown): never {
  if (error instanceof ProviderAuthError) throw new CliError(error.message);
  throw error;
}

/** 解析目标 provider 的可用登录方式（CLI 提示与 --type 校验共用）。 */
export async function providerLoginTypes(piAiProvider: string): Promise<ProviderLoginType[]> {
  try {
    return await listProviderLoginTypes(piAiProvider);
  } catch (error) {
    rethrowAuthError(error);
  }
}

/** readline 上的 AuthInteraction（prompt 四型 + notify 事件呈现；不含 secret 回显）。 */
function createReadlineInteraction(rl: readline.Interface): ProviderAuthInteraction {
  const question = (prompt: string): Promise<string> =>
    new Promise((resolve) => rl.question(prompt, (ans) => resolve(ans.trim())));
  return {
    async prompt(prompt) {
      switch (prompt.type) {
        case 'secret':
          return passwordQuestion(rl, `${prompt.message}: `);
        case 'select': {
          console.log(prompt.message);
          prompt.options.forEach((opt, i) => {
            console.log(`${i + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ''}`);
          });
          const raw = await question('> ');
          const idx = parseInt(raw, 10) - 1;
          const picked = prompt.options[idx];
          if (!picked) throw new CliError('Invalid selection');
          return picked.id;
        }
        case 'manual_code':
        case 'text':
        default:
          return question(`${prompt.message}${prompt.placeholder ? ` (${prompt.placeholder})` : ''}: `);
      }
    },
    notify(event) {
      switch (event.type) {
        case 'auth_url':
          console.log(`\nOpen this URL to authorize:\n  ${event.url}`);
          if (event.instructions) console.log(event.instructions);
          break;
        case 'device_code':
          console.log(`\nDevice authorization:`);
          console.log(`  Code: ${event.userCode}`);
          console.log(`  URL:  ${event.verificationUri}`);
          if (event.expiresInSeconds) console.log(`  (expires in ${event.expiresInSeconds}s)`);
          break;
        case 'info': {
          const links = event.links?.map((l) => `  ${l.label ? `${l.label}: ` : ''}${l.url}`) ?? [];
          console.log([event.message, ...links].join('\n'));
          break;
        }
        case 'progress':
          console.log(event.message);
          break;
      }
    },
  };
}

/**
 * 交互登录并把凭证持久化到workspace Credentials owner。
 * 成功打印来源标签（不含 secret）；失败 loud 上抛（CliError / pi-ai ModelsError）。
 */
export async function runProviderLogin(opts: {
  piAiProvider: string;
  type: ProviderLoginType;
  /** 显式 setup；Models login 的 raw store 仅在本函数组合闭包内创建。 */
  authentication: AuthenticationSetupCapability;
  /** 测试/调用方注入 readline（缺省自建并负责关闭）。 */
  rl?: readline.Interface;
}): Promise<void> {
  const ownRl = opts.rl ?? readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const { providerName } = await loginProvider({
      providerId: opts.piAiProvider,
      type: opts.type,
      backend: opts.authentication,
      interaction: createReadlineInteraction(ownRl),
    });
    console.log(`✓ Logged in to ${providerName} (${opts.type}); credential stored in workspace credentials file`);
  } catch (error) {
    rethrowAuthError(error);
  } finally {
    if (!opts.rl) ownRl.close();
  }
}

/** 登出：删除 stored credential（OAuth/api_key 同一存储）。 */
export async function runProviderLogout(opts: {
  piAiProvider: string;
  /** 显式 setup；Models login 的 raw store 仅在本函数组合闭包内创建。 */
  authentication: AuthenticationSetupCapability;
}): Promise<void> {
  try {
    const { providerName } = await logoutProvider({
      providerId: opts.piAiProvider,
      backend: opts.authentication,
    });
    console.log(`✓ Logged out from ${providerName} (stored credential removed)`);
  } catch (error) {
    rethrowAuthError(error);
  }
}
