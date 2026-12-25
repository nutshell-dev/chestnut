import { describe, it } from 'vitest';
import { RuleTester } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import noBypassL1HostGlobals from '../../../.config/eslint-rules/no-bypass-l1-host-globals.js';

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  },
});

describe('eslint custom rule: no-bypass-l1-host-globals (phase 2418)', () => {
  ruleTester.run('no-bypass-l1-host-globals', noBypassL1HostGlobals, {
    valid: [
      {
        code: "process.on('SIGINT', fn); process.kill(1); process.platform; process.pid; process.env;",
        filename: 'src/foundation/process-exec/x.ts',
      },
      {
        code: "process.platform; Buffer.from('a'); type T = Buffer;",
        filename: 'src/foundation/fs/x.ts',
      },
      {
        code: 'process.pid; process.env; process.cwd();',
        filename: 'src/cli/x.ts',
      },
      {
        code: "fetch('https://example.com'); Buffer.from('a');",
        filename: 'src/foundation/llm-provider/x.ts',
      },
      {
        code: "new WebSocket('ws://x');",
        filename: 'src/foundation/transport/x.ts',
      },
      {
        code: 'crypto.randomUUID();',
        filename: 'src/foundation/node-utils/x.ts',
      },
      {
        code: "const fetch = () => undefined; fetch(); type Buffer = string; type T = Buffer;",
        filename: 'src/core/x.ts',
      },
      {
        code: "const process = { platform: 'test' }; process.platform; cfg.platform; process.stdout.off('resize', h);",
        filename: 'src/core/x.ts',
      },
      {
        code: 'process.pid; fetch(url); Buffer.from(value);',
        filename: 'tests/foundation/example.test.ts',
      },
    ],
    invalid: [
      {
        code: 'process.kill(1);',
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'forbiddenProcessMember' }],
      },
      {
        code: "process.on('SIGINT', fn);",
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'forbiddenProcessMember' }],
      },
      {
        code: 'process.platform;',
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'forbiddenProcessMember' }],
      },
      {
        code: "fetch('https://example.com');",
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'forbiddenHostGlobal' }],
      },
      {
        code: "Buffer.from('a');",
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'forbiddenHostGlobal' }],
      },
      {
        code: 'type T = Buffer;',
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'forbiddenBufferType' }],
      },
      {
        code: 'process.pid;',
        filename: 'src/foundation/file-watcher/x.ts',
        errors: [{ messageId: 'forbiddenProcessMember' }],
      },
      {
        code: 'globalThis.crypto.randomUUID();',
        filename: 'src/foundation/file-watcher/x.ts',
        errors: [{ messageId: 'forbiddenHostGlobal' }],
      },
      {
        code: 'const { WebSocket: W } = globalThis;',
        filename: 'src/foundation/file-watcher/x.ts',
        errors: [{ messageId: 'forbiddenHostGlobal' }],
      },
      {
        code: 'const { kill } = process;',
        filename: 'src/foundation/file-watcher/x.ts',
        errors: [{ messageId: 'forbiddenProcessMember' }],
      },
      {
        code: 'const p = process; p.platform;',
        filename: 'src/foundation/file-watcher/x.ts',
        errors: [{ messageId: 'forbiddenProcessMember' }],
      },
      {
        code: "globalThis['fetch'](url);",
        filename: 'src/core/x.ts',
        errors: [{ messageId: 'forbiddenHostGlobal' }],
      },
    ],
  });
});
