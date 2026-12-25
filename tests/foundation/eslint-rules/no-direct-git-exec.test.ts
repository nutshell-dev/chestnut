import { describe, it } from 'vitest';
import { RuleTester } from 'eslint';
import noDirectGitExec from '../../../.config/eslint-rules/no-direct-git-exec.js';

const ruleTester = new RuleTester({
  languageOptions: {
    parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
  },
});

describe('eslint custom rule: no-direct-git-exec (phase 2418)', () => {
  ruleTester.run('no-direct-git-exec', noDirectGitExec, {
    valid: [
      {
        code: "exec('git', ['status']); resolveHostCommand('git status');",
        filename: 'src/foundation/version-engine/repo.ts',
      },
      {
        code: "exec('echo', ['git']); execFile('git-helper');",
        filename: 'src/core/x.ts',
      },
      {
        code: "resolveHostCommand('git-helper run'); const kind = 'git';",
        filename: 'src/cli/x.ts',
      },
      {
        code: 'exec(command); exec(`git-${kind}`);',
        filename: 'src/core/x.ts',
      },
    ],
    invalid: [
      {
        code: "exec('git', ['status']);",
        filename: 'src/core/x.ts',
        errors: [{ messageId: 'directGitExec' }],
      },
      {
        code: "proc.spawn('git.exe', ['status']);",
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'directGitExec' }],
      },
      {
        code: "exec('/usr/bin/git', ['status']);",
        filename: 'src/core/x.ts',
        errors: [{ messageId: 'directGitExec' }],
      },
      {
        code: "execFileSync('git', ['status']);",
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'directGitExec' }],
      },
      {
        code: 'exec(`git`, ["status"]);',
        filename: 'src/core/x.ts',
        errors: [{ messageId: 'directGitExec' }],
      },
      {
        code: "execWithHandle('C:\\\\tools\\\\git.exe', ['status']);",
        filename: 'src/core/x.ts',
        errors: [{ messageId: 'directGitExec' }],
      },
      {
        code: "resolveHostCommand('git status');",
        filename: 'src/cli/x.ts',
        errors: [{ messageId: 'directGitHostCommand' }],
      },
      {
        code: "resolveHostCommand('  git.exe --version');",
        filename: 'src/core/x.ts',
        errors: [{ messageId: 'directGitHostCommand' }],
      },
    ],
  });
});
