/**
 * Custom ESLint rule: no-bypass-l1-host-globals
 *
 * 应然 (phase 2418): process 受控成员与 crypto/fetch/WebSocket/Buffer
 * 只能由其 L1 owner 或明确放行的 L6 入口访问；不得经 globalThis、
 * 解构、简单别名或 Buffer 类型位绕过宿主能力边界。
 */

const L6_ENTRY_PREFIXES = [
  'src/cli/', 'src/daemon/', 'src/watchdog/',
  'src/assembly/', 'src/bootstrap/', 'src/viewport/',
];
const PROCESS_EXEC = ['src/foundation/process-exec/'];
const PROCESS_MEMBER_RULES = [
  { members: ['platform'], allowed: ['src/foundation/fs/', ...PROCESS_EXEC] },
  { members: ['pid', 'env'], allowed: [...PROCESS_EXEC, ...L6_ENTRY_PREFIXES] },
  { members: ['cwd'], allowed: L6_ENTRY_PREFIXES },
  {
    members: [
      'on', 'once', 'off', 'addListener', 'removeListener',
      'prependListener', 'prependOnceListener', 'removeAllListeners',
      'kill', 'abort', 'arch', 'chdir', 'umask', 'dlopen', 'execPath', 'execArgv',
      'getuid', 'geteuid', 'getgid', 'getegid', 'getgroups',
      'setuid', 'setgid', 'seteuid', 'setegid', 'initgroups', 'setgroups',
      'memoryUsage', 'cpuUsage', 'resourceUsage', 'hrtime',
      'send', 'disconnect', 'emitWarning', 'reallyExit', 'binding', '_linkedBinding',
      'setUncaughtExceptionCaptureCallback', 'hasUncaughtExceptionCaptureCallback',
    ],
    allowed: PROCESS_EXEC,
  },
];
const GLOBAL_RULES = [
  { name: 'crypto', allowed: ['src/foundation/node-utils/'] },
  { name: 'fetch', allowed: ['src/foundation/llm-provider/'] },
  { name: 'WebSocket', allowed: ['src/foundation/transport/'] },
  {
    name: 'Buffer',
    allowed: [
      'src/foundation/fs/', 'src/foundation/process-exec/',
      'src/foundation/llm-provider/', 'src/foundation/node-utils/',
      'src/foundation/version-engine/',
    ],
  },
];

function relativeFilename(filename) {
  const normalized = (filename || '').replace(/\\/g, '/');
  const index = normalized.indexOf('/src/');
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function isAllowed(filename, prefixes) {
  return prefixes.some(prefix => filename.startsWith(prefix));
}

function propertyName(node) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name;
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value;
  }
  if (node.computed && node.property.type === 'TemplateLiteral'
    && node.property.expressions.length === 0 && node.property.quasis.length === 1) {
    return node.property.quasis[0].value.cooked;
  }
  return undefined;
}

function isNonValueIdentifier(node) {
  const parent = node.parent;
  if (!parent) return true;
  if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed) return true;
  if (parent.type === 'Property' && parent.key === node
    && (!parent.shorthand || parent.parent.type === 'ObjectPattern')) return true;
  if (parent.type === 'VariableDeclarator' && parent.id === node) return true;
  if (parent.id === node && /(?:Declaration|Definition)$/.test(parent.type)) return true;
  if (parent.type.startsWith('Import') || parent.type.startsWith('Export')) return true;
  return new Set([
    'TSTypeReference', 'TSTypeQuery', 'TSQualifiedName', 'TSTypeAliasDeclaration',
    'TSInterfaceDeclaration', 'TSPropertySignature', 'TSMethodSignature',
    'TSImportType', 'TSParameterProperty', 'MethodDefinition', 'PropertyDefinition',
  ]).has(parent.type);
}

/** @type {import('eslint').Rule.RuleModule} */
export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Host globals and controlled process members must only be accessed by their assigned L1 owners',
      category: 'Best Practices',
    },
    schema: [],
    messages: {
      forbiddenProcessMember: 'Controlled process member access is forbidden here; use the assigned L1 ProcessExec or L6 entry boundary.',
      forbiddenHostGlobal: 'Host global capability access is forbidden here; use the capability exposed by its assigned L1 owner.',
      forbiddenBufferType: 'Buffer type references are forbidden here; use a host-neutral type from the assigned L1 owner boundary.',
    },
  },

  create(context) {
    const filename = relativeFilename(context.filename);
    if (!filename.startsWith('src/')) return {};
    const processMembers = new Set(PROCESS_MEMBER_RULES
      .filter(rule => !isAllowed(filename, rule.allowed))
      .flatMap(rule => rule.members));
    const hostGlobals = new Set(GLOBAL_RULES
      .filter(rule => !isAllowed(filename, rule.allowed))
      .map(rule => rule.name));
    if (processMembers.size === 0 && hostGlobals.size === 0) return {};

    const sourceCode = context.sourceCode;
    const processAliases = new Set();
    const globalThisAliases = new Set();
    function isShadowed(node, name) {
      let scope = sourceCode.getScope(node);
      while (scope) {
        if (scope.type !== 'global' && scope.variables.some(variable => variable.name === name)) return true;
        scope = scope.upper;
      }
      return false;
    }
    function isProcessRef(node) {
      return node?.type === 'Identifier'
        && ((node.name === 'process' && !isShadowed(node, 'process')) || processAliases.has(node.name));
    }
    function isGlobalThisRef(node) {
      return node?.type === 'Identifier'
        && ((node.name === 'globalThis' && !isShadowed(node, 'globalThis')) || globalThisAliases.has(node.name));
    }

    return {
      VariableDeclarator(node) {
        if (node.id.type === 'Identifier' && isProcessRef(node.init)) processAliases.add(node.id.name);
        if (node.id.type === 'Identifier' && isGlobalThisRef(node.init)) globalThisAliases.add(node.id.name);
        if (node.id.type !== 'ObjectPattern') return;
        const processRef = isProcessRef(node.init);
        const globalThisRef = isGlobalThisRef(node.init);
        if (!processRef && !globalThisRef) return;
        for (const property of node.id.properties) {
          if (property.type !== 'Property') continue;
          const name = property.key.type === 'Identifier'
            ? property.key.name
            : property.key.type === 'Literal' && typeof property.key.value === 'string'
              ? property.key.value
              : undefined;
          if (processRef && processMembers.has(name)) {
            context.report({ node: property, messageId: 'forbiddenProcessMember' });
          }
          if (globalThisRef && hostGlobals.has(name)) {
            context.report({ node: property, messageId: 'forbiddenHostGlobal' });
          }
        }
      },

      MemberExpression(node) {
        const name = propertyName(node);
        if (isProcessRef(node.object) && processMembers.has(name)) {
          context.report({ node, messageId: 'forbiddenProcessMember' });
        } else if (isGlobalThisRef(node.object) && hostGlobals.has(name)) {
          context.report({ node, messageId: 'forbiddenHostGlobal' });
        }
      },

      Identifier(node) {
        if (!hostGlobals.has(node.name) || isShadowed(node, node.name) || isNonValueIdentifier(node)) return;
        context.report({ node, messageId: 'forbiddenHostGlobal' });
      },

      TSTypeReference(node) {
        if (hostGlobals.has('Buffer') && node.typeName.type === 'Identifier'
          && node.typeName.name === 'Buffer' && !isShadowed(node, 'Buffer')) {
          context.report({ node, messageId: 'forbiddenBufferType' });
        }
      },
    };
  },
};
