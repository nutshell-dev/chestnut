/**
 * Custom ESLint rule: no-direct-new-nodefilesystem
 *
 * 应然 (M#3 资源唯一归属 + M#7 模块边界稳定 + phase 1283):
 * `new NodeFileSystem` 只在 bootstrap site 构造、其他模块通过 fsFactory 注入。
 *
 * scope: src/ outside allowlist
 *
 * 匹配的 pattern:
 *   NewExpression { callee: Identifier { name: 'NodeFileSystem' } }
 *
 * Allowlist (prefix match, 7 sites):
 *   - src/assembly/assemble.ts
 *   - src/assembly/core-infrastructure.ts
 *   - src/cli/index.ts
 *   - src/daemon/daemon-entry.ts
 *   - src/daemon/daemon-handlers.ts
 *   - src/watchdog/watchdog-entry.ts
 *   - src/foundation/version-store/archive.ts (公开档案装配入口；scratch FS 与源库 FS 分根)
 *   - src/foundation/fs/ (NodeFileSystem 自身实现 dir)
 *
 * phase 359: 22nd src ESLint rule
 *
 * Why this rule in addition to depcruise `nodefilesystem-only-from-bootstrap`:
 *   depcruise rule `to` 仅匹配 `^src/foundation/fs/node-fs(\.ts)?$` 直接 import、
 *   绕过路径 `import { NodeFileSystem } from 'src/foundation/fs/index.js'`
 *   (barrel re-exports NodeFileSystem)。本 ESLint rule 守 instantiation 层、
 *   barrel-bypass 也 catches。(phase 363 调研记录、planted barrel import 实证.)
 *   两者 defense-in-depth、不互替。
 */

const ALLOWLIST_PREFIXES = [
  'src/assembly/assemble.ts',
  'src/assembly/core-infrastructure.ts',
  'src/cli/index.ts',
  'src/daemon/daemon-entry.ts',
  'src/daemon/daemon-handlers.ts',
  'src/watchdog/watchdog-entry.ts',
  'src/foundation/version-store/archive.ts',
  'src/foundation/fs/',
];

function isAllowlisted(filename) {
  for (const p of ALLOWLIST_PREFIXES) {
    if (filename.includes(p)) return true;
  }
  return false;
}

function basenameOf(filepath) {
  const idx = filepath.lastIndexOf('/');
  return idx === -1 ? filepath : filepath.slice(idx + 1);
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description:
        'src/ forbids direct `new NodeFileSystem` outside bootstrap sites (M#3+M#7, phase 1283)',
      category: 'Best Practices',
    },
    schema: [],
    messages: {
      directNewNodeFileSystem:
        'Direct `new NodeFileSystem` in `{{file}}` violates M#3+M#7 (FileSystem injection single path). Inject fsFactory instead. Only bootstrap sites may construct directly.',
    },
  },

  create(context) {
    const filename = context.filename || '';
    if (!filename.includes('src/')) return {};
    if (filename.endsWith('.d.ts')) return {};
    if (isAllowlisted(filename)) return {};

    const base = basenameOf(filename);

    return {
      NewExpression(node) {
        if (node.callee.type !== 'Identifier') return;
        if (node.callee.name !== 'NodeFileSystem') return;
        context.report({
          node,
          messageId: 'directNewNodeFileSystem',
          data: { file: base },
        });
      },
    };
  },
};
