/**
 * Custom ESLint rule: no-direct-git-exec
 *
 * 应然 (phase 2418): Git 宿主能力只归 L1 VersionEngine；其他 src 调用方
 * 不得经进程执行 API 或 host-command resolver 绕过该边界。
 */

const GIT_EXEC_CALLEES = new Set([
  'exec', 'execWithHandle', 'execute', 'spawn', 'spawnDetached',
  'spawnSync', 'execFile', 'execFileSync',
]);

function staticString(node) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Direct git process execution must stay inside the L1 VersionEngine owner boundary',
      category: 'Best Practices',
    },
    schema: [],
    messages: {
      directGitExec: 'Do not execute git directly outside L1 VersionEngine; use the owned VersionEngine capability instead.',
      directGitHostCommand: 'Do not resolve a git host command outside L1 VersionEngine; use the owned VersionEngine capability instead.',
    },
  },

  create(context) {
    const filename = (context.filename || '').replace(/\\/g, '/');
    if (filename.includes('/src/foundation/version-engine/')
      || filename.startsWith('src/foundation/version-engine/')) return {};

    return {
      CallExpression(node) {
        const callee = node.callee;
        const calleeName = callee.type === 'Identifier'
          ? callee.name
          : callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier'
            ? callee.property.name
            : undefined;
        const firstArgText = staticString(node.arguments[0]);
        if (calleeName === undefined || firstArgText === undefined || firstArgText === null) return;
        if (GIT_EXEC_CALLEES.has(calleeName) && /^(?:.*[/\\])?git(?:\.exe)?$/i.test(firstArgText)) {
          context.report({ node, messageId: 'directGitExec' });
        } else if (calleeName === 'resolveHostCommand' && /^\s*git(?:\.exe)?(?:\s|$)/i.test(firstArgText)) {
          context.report({ node, messageId: 'directGitHostCommand' });
        }
      },
    };
  },
};
