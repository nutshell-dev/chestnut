#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const L1_MODULE_PREFIXES = [
  'src/foundation/fs/',
  'src/foundation/process-exec/',
  'src/foundation/file-watcher/',
  'src/foundation/node-utils/',
  'src/foundation/llm-provider/',
  'src/foundation/version-engine/',
  'src/foundation/transport/',
  'src/foundation/clock/',
];

export const EXTERNAL_MODULE_OWNER_RULES = [
  {
    owner: 'FileSystem (fs)',
    packages: [],
    builtins: ['fs', 'fs/promises'],
    allowed: ['src/foundation/fs/', 'src/foundation/process-exec/spawn-detached.ts'],
  },
  {
    owner: 'FileSystem / ProcessExec (os)',
    packages: [],
    builtins: ['os'],
    allowed: ['src/foundation/fs/', 'src/foundation/process-exec/'],
  },
  {
    owner: 'ProcessExec (child_process)',
    packages: [],
    builtins: ['child_process'],
    allowed: ['src/foundation/process-exec/'],
  },
  {
    owner: 'Transport (net)',
    packages: [],
    builtins: ['net'],
    allowed: ['src/foundation/transport/'],
  },
  {
    owner: 'FileWatcher (chokidar)',
    packages: ['chokidar'],
    builtins: [],
    allowed: ['src/foundation/file-watcher/'],
  },
  {
    owner: 'LLMProvider (SDK/tokenizers/module)',
    packages: ['@earendil-works/pi-ai', '@huggingface/tokenizers', 'js-tiktoken'],
    builtins: ['module'],
    allowed: ['src/foundation/llm-provider/'],
  },
  {
    owner: 'NodeUtils (crypto/util/string_decoder)',
    packages: [],
    builtins: ['crypto', 'util', 'string_decoder'],
    allowed: ['src/foundation/node-utils/'],
  },
  {
    owner: 'Unassigned Node builtins (all forbidden)',
    packages: [],
    builtins: [
      'http', 'https', 'http2', 'tls', 'dns', 'dgram', 'stream', 'worker_threads',
      'cluster', 'vm', 'v8', 'inspector', 'perf_hooks', 'zlib', 'process', 'async_hooks',
    ],
    allowed: [],
  },
];

export const FORBIDDEN_EXTERNAL_MODULES = new Set(
  EXTERNAL_MODULE_OWNER_RULES.flatMap(rule => [
    ...(rule.packages ?? []),
    ...(rule.builtins ?? []).flatMap(name => [name, `node:${name}`]),
  ]),
);

const EVENT_PROCESS_MEMBERS = [
  'on', 'once', 'off', 'addListener', 'removeListener',
  'prependListener', 'prependOnceListener', 'removeAllListeners',
];

const OS_PROCESS_MEMBERS = [
  'kill', 'abort', 'arch', 'chdir', 'umask', 'dlopen', 'execPath', 'execArgv',
  'getuid', 'geteuid', 'getgid', 'getegid', 'getgroups',
  'setuid', 'setgid', 'seteuid', 'setegid', 'initgroups', 'setgroups',
  'memoryUsage', 'cpuUsage', 'resourceUsage', 'hrtime',
  'send', 'disconnect', 'emitWarning', 'reallyExit', 'binding', '_linkedBinding',
  'setUncaughtExceptionCaptureCallback', 'hasUncaughtExceptionCaptureCallback',
];

export const L6_ENTRY_PREFIXES = [
  'src/cli/',
  'src/daemon/',
  'src/watchdog/',
  'src/assembly/',
  'src/bootstrap/',
  'src/viewport/',
];

export const PROCESS_MEMBER_OWNER_RULES = [
  { member: 'platform', allowed: ['src/foundation/fs/', 'src/foundation/process-exec/'] },
  {
    member: 'pid',
    allowed: ['src/foundation/process-exec/', ...L6_ENTRY_PREFIXES],
  },
  {
    // Phase 2408 将 getChestnutRoot() 迁回 L6 后移除 instance-paths.ts 单文件豁免
    member: 'env',
    allowed: [
      'src/foundation/process-exec/',
      ...L6_ENTRY_PREFIXES,
      'src/foundation/claw-identity/instance-paths.ts',
    ],
  },
  {
    // Phase 2408 将 getChestnutRoot() 迁回 L6 后移除 instance-paths.ts 单文件豁免
    member: 'cwd',
    allowed: [
      ...L6_ENTRY_PREFIXES,
      'src/foundation/claw-identity/instance-paths.ts',
    ],
  },
  ...[...EVENT_PROCESS_MEMBERS, ...OS_PROCESS_MEMBERS].map(member => ({
    member,
    allowed: ['src/foundation/process-exec/'],
  })),
];

export const FORBIDDEN_PROCESS_MEMBERS = new Set(
  PROCESS_MEMBER_OWNER_RULES.map(rule => rule.member),
);

export const FORBIDDEN_GLOBAL_OWNER_RULES = [
  { name: 'crypto', allowed: ['src/foundation/node-utils/'] },
  { name: 'fetch', allowed: ['src/foundation/llm-provider/'] },
  { name: 'WebSocket', allowed: ['src/foundation/transport/'] },
  {
    name: 'Buffer',
    allowed: [
      'src/foundation/fs/',
      'src/foundation/process-exec/',
      'src/foundation/llm-provider/',
      'src/foundation/node-utils/',
      'src/foundation/version-engine/',
    ],
    forbidTypePosition: true,
  },
];

const wordRegexCache = new Map();
function getWordSetRegex(words) {
  const key = [...words].sort().join('|');
  let re = wordRegexCache.get(key);
  if (!re) {
    re = new RegExp(`\\b(?:${key})\\b`);
    wordRegexCache.set(key, re);
  }
  return re;
}
const GIT_EXEC_CALLEES = new Set([
  'exec', 'execWithHandle', 'execute', 'spawn', 'spawnDetached',
  'spawnSync', 'execFile', 'execFileSync',
]);
const VERSION_ENGINE_ALLOWED = ['src/foundation/version-engine/'];

function toPosixRelative(repoRoot, fileName) {
  return path.relative(repoRoot, path.resolve(fileName)).split(path.sep).join('/');
}

function isProductionSourceFile(relPath) {
  return relPath.startsWith('src/') && !relPath.endsWith('.d.ts');
}

function isAllowedForFile(relPath, allowedPaths) {
  return allowedPaths.some(entry => (entry.endsWith('/') ? relPath.startsWith(entry) : relPath === entry));
}

function matchesModuleRule(spec, rule) {
  if ((rule.packages ?? []).some(pkg => spec === pkg || spec.startsWith(`${pkg}/`))) {
    return true;
  }
  const bare = spec.startsWith('node:') ? spec.slice('node:'.length) : spec;
  return (rule.builtins ?? []).some(b => bare === b || bare.startsWith(`${b}/`));
}

function positionOf(sourceFile, node) {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: pos.line + 1, column: pos.character + 1 };
}

export function collectModuleViolations(sourceFile, relPath, forbiddenModules) {
  const violations = [];
  const useLegacySet = forbiddenModules instanceof Set;
  const record = (node, kind, target) => {
    let matchedRule;
    if (useLegacySet) {
      if (!forbiddenModules.has(target)) return;
    } else {
      matchedRule = EXTERNAL_MODULE_OWNER_RULES.find(rule =>
        matchesModuleRule(target, rule) && !isAllowedForFile(relPath, rule.allowed));
      if (!matchedRule) return;
    }
    const { line, column } = positionOf(sourceFile, node);
    violations.push({
      file: relPath,
      line,
      column,
      kind,
      target,
      message: useLegacySet
        ? `L2+ source must not reference external module '${target}' via ${kind}; use L1 boundary APIs`
        : `Source must not reference external module '${target}' via ${kind}; owned by ${matchedRule.owner}`,
    });
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier
      && (ts.isStringLiteral(node.moduleSpecifier) || ts.isNoSubstitutionTemplateLiteral(node.moduleSpecifier))) {
      record(node, 'import', node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier
      && (ts.isStringLiteral(node.moduleSpecifier) || ts.isNoSubstitutionTemplateLiteral(node.moduleSpecifier))) {
      record(node, 'export-from', node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
      && (ts.isStringLiteral(node.argument.literal) || ts.isNoSubstitutionTemplateLiteral(node.argument.literal))) {
      record(node, 'import-type-node', node.argument.literal.text);
    } else if (ts.isExternalModuleReference(node) && node.expression
      && (ts.isStringLiteral(node.expression) || ts.isNoSubstitutionTemplateLiteral(node.expression))) {
      record(node, 'import-equals-require', node.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments && node.arguments.length > 0
      && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        record(node, 'dynamic-import', node.arguments[0].text);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        record(node, 'require', node.arguments[0].text);
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

function isProcessTypeFactory(checker, processType, processSymbolFqn) {
  const isProcessType = (type, depth = 0) => {
    if (!type || depth > 4) return false;
    if (type === processType) return true;
    if (type.symbol && processSymbolFqn !== undefined
      && checker.getFullyQualifiedName(type.symbol) === processSymbolFqn) {
      return true;
    }
    if (type.target) return isProcessType(type.target, depth + 1);
    return false;
  };
  return isProcessType;
}

function findVariableInitializer(node) {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isVariableDeclaration(current) && current.name === node) return current.initializer;
    if (ts.isVariableDeclaration(current) || ts.isSourceFile(current)) return undefined;
  }
  return undefined;
}

export function collectProcessMemberViolations(sourceFile, relPath, checker, forbiddenMembers) {
  const violations = [];
  if (!forbiddenMembers || forbiddenMembers.size === 0) return violations;

  const processSymbol = checker.resolveName('process', sourceFile, ts.SymbolFlags.Value, false);
  if (!processSymbol) return violations;
  const processType = checker.getTypeOfSymbolAtLocation(processSymbol, sourceFile);
  const processSymbolFqn = processType.symbol ? checker.getFullyQualifiedName(processType.symbol) : undefined;
  const isProcessType = isProcessTypeFactory(checker, processType, processSymbolFqn);

  const record = (node, memberName) => {
    if (!forbiddenMembers.has(memberName)) return;
    const { line, column } = positionOf(sourceFile, node);
    violations.push({
      file: relPath,
      line,
      column,
      kind: 'process-member',
      target: `process.${memberName}`,
      message: `Source must not access NodeJS.Process member '${memberName}' outside its L1 ProcessExec boundary`,
    });
  };

  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
      if (forbiddenMembers.has(node.name.text)
        && isProcessType(checker.getTypeAtLocation(node.expression))) {
        record(node, node.name.text);
      }
    } else if (ts.isElementAccessExpression(node)
      && node.argumentExpression
      && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
      && forbiddenMembers.has(node.argumentExpression.text)) {
      if (isProcessType(checker.getTypeAtLocation(node.expression))) {
        record(node, node.argumentExpression.text);
      }
    } else if (ts.isObjectBindingPattern(node)) {
      const initializer = findVariableInitializer(node);
      if (initializer && isProcessType(checker.getTypeAtLocation(initializer))) {
        for (const element of node.elements) {
          if (!ts.isBindingElement(element)) continue;
          const nameNode = element.propertyName ?? element.name;
          if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) {
            record(element, nameNode.text);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

function getGlobalThisType(checker, sourceFile) {
  const sym = checker.resolveName('globalThis', sourceFile, ts.SymbolFlags.Value, false);
  return sym ? checker.getTypeOfSymbolAtLocation(sym, sourceFile) : undefined;
}

function isGlobalThisType(checker, type, globalThisType, depth = 0) {
  if (!type || depth > 4) return false;
  if (globalThisType && type === globalThisType) return true;
  if (type.symbol && (type.symbol.name === 'globalThis'
    || (globalThisType?.symbol && type.symbol === globalThisType.symbol))) {
    return true;
  }
  if (type.target) return isGlobalThisType(checker, type.target, globalThisType, depth + 1);
  return false;
}

function isGlobalDeclarationSymbol(checker, sym) {
  if (!sym) return false;
  const resolved = (sym.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(sym) : sym;
  return Boolean(resolved.declarations && resolved.declarations.length > 0
    && resolved.declarations.every(decl => {
      const sf = decl.getSourceFile();
      return sf.isDeclarationFile && !sf.isExternalModule;
    }));
}

export function collectGlobalSymbolViolations(sourceFile, relPath, checker, forbiddenGlobals, typePositionGlobals = new Set()) {
  const violations = [];
  if (!forbiddenGlobals || forbiddenGlobals.size === 0) return violations;

  const globalThisType = getGlobalThisType(checker, sourceFile);

  const record = (node, targetName, displayTarget) => {
    const { line, column } = positionOf(sourceFile, node);
    violations.push({
      file: relPath,
      line,
      column,
      kind: 'global-symbol',
      target: displayTarget ?? targetName,
      message: `Source must not access global external capability '${targetName}' outside its L1 owner module`,
    });
  };

  const isNonValueIdentifierPosition = (node) => {
    const parent = node.parent;
    if (!parent) return true;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
    if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
    if (ts.isShorthandPropertyAssignment(parent)) return false;
    if (ts.isBindingElement(parent)) return true;
    if (ts.isPropertySignature(parent) || ts.isMethodSignature(parent)
      || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent)
      || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)
      || ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent)) {
      return true;
    }
    if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)
      || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) {
      return true;
    }
    if (ts.isTypeQueryNode(parent)) return true;
    if (parent.name === node && (ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent)
      || ts.isClassDeclaration(parent) || ts.isParameter(parent) || ts.isInterfaceDeclaration(parent)
      || ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent))) {
      return true;
    }
    return false;
  };

  const visit = (node) => {
    if (ts.isIdentifier(node) && typePositionGlobals.has(node.text)
      && node.parent && ts.isTypeReferenceNode(node.parent) && node.parent.typeName === node) {
      const sym = checker.getSymbolAtLocation(node);
      if (isGlobalDeclarationSymbol(checker, sym)) {
        record(node, node.text);
      }
    } else if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)
      && forbiddenGlobals.has(node.name.text)
      && isGlobalThisType(checker, checker.getTypeAtLocation(node.expression), globalThisType)) {
      record(node, node.name.text, `globalThis.${node.name.text}`);
    } else if (ts.isElementAccessExpression(node)
      && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
      && forbiddenGlobals.has(node.argumentExpression.text)
      && isGlobalThisType(checker, checker.getTypeAtLocation(node.expression), globalThisType)) {
      record(node, node.argumentExpression.text, `globalThis.${node.argumentExpression.text}`);
    } else if (ts.isObjectBindingPattern(node)) {
      const initializer = findVariableInitializer(node);
      if (initializer && isGlobalThisType(checker, checker.getTypeAtLocation(initializer), globalThisType)) {
        for (const element of node.elements) {
          if (!ts.isBindingElement(element)) continue;
          const nameNode = element.propertyName ?? element.name;
          if ((ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode))
            && forbiddenGlobals.has(nameNode.text)) {
            record(element, nameNode.text, `globalThis.${nameNode.text}`);
          }
        }
      }
    } else if (ts.isIdentifier(node) && forbiddenGlobals.has(node.text)) {
      if (node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node) {
        const shorthandSymbol = typeof checker.getShorthandAssignmentValueSymbol === 'function'
          ? checker.getShorthandAssignmentValueSymbol(node.parent)
          : undefined;
        if (isGlobalDeclarationSymbol(checker, shorthandSymbol)) {
          record(node, node.text);
        }
      } else if (!isNonValueIdentifierPosition(node)) {
        const sym = checker.getSymbolAtLocation(node);
        if (isGlobalDeclarationSymbol(checker, sym)) {
          record(node, node.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

export function collectDirectGitExecViolations(sourceFile, relPath) {
  const violations = [];
  if (isAllowedForFile(relPath, VERSION_ENGINE_ALLOWED)) return violations;

  const record = (node, target, message) => {
    const { line, column } = positionOf(sourceFile, node);
    violations.push({ file: relPath, line, column, kind: 'version-engine-bypass', target, message });
  };

  const visit = (node) => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const expr = node.expression;
      let calleeName;
      if (ts.isIdentifier(expr)) calleeName = expr.text;
      else if (ts.isPropertyAccessExpression(expr)) calleeName = expr.name.text;
      const firstArg = node.arguments[0];
      if (calleeName && (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg))) {
        const text = firstArg.text;
        if (GIT_EXEC_CALLEES.has(calleeName) && /^(?:.*[/\\])?git(?:\.exe)?$/i.test(text)) {
          record(node, `${calleeName}('git')`, `Source must not invoke git directly via ${calleeName}('git', ...); use L1 VersionEngine`);
        } else if (calleeName === 'resolveHostCommand' && /^\s*git(?:\.exe)?(?:\s|$)/i.test(text)) {
          record(node, "resolveHostCommand('git ...')", 'Source must not resolve direct git command outside L1 VersionEngine');
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

export function checkExternalBoundary({
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  extraFiles,
  forbiddenModules,
  forbiddenProcessMembers,
  forbiddenGlobals,
  onlyExtraFiles = false,
} = {}) {
  const configPath = path.join(repoRoot, 'tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) {
    throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
  }
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, repoRoot);
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.map(err => ts.flattenDiagnosticMessageText(err.messageText, '\n')).join('\n'));
  }

  const compilerOptions = { ...parsed.options, noEmit: true };
  const extraMap = new Map();
  for (const [rel, content] of Object.entries(extraFiles ?? {})) {
    extraMap.set(path.resolve(repoRoot, rel), content);
  }

  const targetFiles = onlyExtraFiles
    ? [...extraMap.keys()]
    : [...new Set([...parsed.fileNames, ...extraMap.keys()])];

  const processFilter = forbiddenProcessMembers instanceof Set ? forbiddenProcessMembers : undefined;
  const globalFilter = forbiddenGlobals !== undefined
    ? new Set(forbiddenGlobals instanceof Set ? [...forbiddenGlobals] : forbiddenGlobals)
    : undefined;

  const violations = [];
  let checkedFiles = 0;
  const typecheckCandidateFiles = [];
  const disallowedByFile = new Map();

  for (const abs of targetFiles) {
    const rel = toPosixRelative(repoRoot, abs);
    if (!isProductionSourceFile(rel)) continue;
    const content = extraMap.has(abs) ? extraMap.get(abs) : ts.sys.readFile(abs);
    if (content === undefined) continue;
    checkedFiles += 1;
    const sourceFile = ts.createSourceFile(
      abs,
      content,
      compilerOptions.target ?? ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.TS,
    );
    violations.push(...collectModuleViolations(sourceFile, rel, forbiddenModules));
    violations.push(...collectDirectGitExecViolations(sourceFile, rel));

    const disallowedMembers = new Set();
    for (const rule of PROCESS_MEMBER_OWNER_RULES) {
      if (!isAllowedForFile(rel, rule.allowed)
        && (!processFilter || processFilter.has(rule.member))) {
        disallowedMembers.add(rule.member);
      }
    }
    const disallowedGlobalNames = new Set();
    const typePositionGlobals = new Set();
    for (const rule of FORBIDDEN_GLOBAL_OWNER_RULES) {
      if (!isAllowedForFile(rel, rule.allowed)
        && (!globalFilter || globalFilter.has(rule.name))) {
        disallowedGlobalNames.add(rule.name);
        if (rule.forbidTypePosition) typePositionGlobals.add(rule.name);
      }
    }

    const needsProcessTypecheck = disallowedMembers.size > 0
      && /\bprocess\b/i.test(content)
      && getWordSetRegex(disallowedMembers).test(content);
    const needsGlobalTypecheck = disallowedGlobalNames.size > 0
      && getWordSetRegex(disallowedGlobalNames).test(content);
    if (needsProcessTypecheck || needsGlobalTypecheck) {
      typecheckCandidateFiles.push(abs);
      disallowedByFile.set(abs, {
        rel,
        disallowedMembers: needsProcessTypecheck ? disallowedMembers : new Set(),
        disallowedGlobalNames: needsGlobalTypecheck ? disallowedGlobalNames : new Set(),
        typePositionGlobals: needsGlobalTypecheck ? typePositionGlobals : new Set(),
      });
    }
  }

  if (typecheckCandidateFiles.length > 0) {
    const baseHost = ts.createCompilerHost(compilerOptions);
    const virtualSourceCache = new Map();
    const host = {
      ...baseHost,
      resolveModuleNames(moduleNames) {
        return moduleNames.map(() => undefined);
      },
      fileExists(fileName) {
        if (extraMap.has(path.resolve(fileName))) return true;
        return baseHost.fileExists(fileName);
      },
      readFile(fileName) {
        if (extraMap.has(path.resolve(fileName))) return extraMap.get(path.resolve(fileName));
        return baseHost.readFile(fileName);
      },
      getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
        const abs = path.resolve(fileName);
        if (extraMap.has(abs)) {
          if (!shouldCreateNewSourceFile && virtualSourceCache.has(abs)) {
            return virtualSourceCache.get(abs);
          }
          const sf = ts.createSourceFile(abs, extraMap.get(abs), languageVersion, true, ts.ScriptKind.TS);
          virtualSourceCache.set(abs, sf);
          return sf;
        }
        return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
      },
    };

    const program = ts.createProgram({
      rootNames: typecheckCandidateFiles,
      options: { ...compilerOptions, noResolve: false },
      host,
    });
    const checker = program.getTypeChecker();

    for (const sourceFile of program.getSourceFiles()) {
      const abs = path.resolve(sourceFile.fileName);
      const entry = disallowedByFile.get(abs);
      if (!entry) continue;
      if (entry.disallowedMembers.size > 0) {
        violations.push(...collectProcessMemberViolations(
          sourceFile, entry.rel, checker, entry.disallowedMembers));
      }
      if (entry.disallowedGlobalNames.size > 0) {
        violations.push(...collectGlobalSymbolViolations(
          sourceFile, entry.rel, checker, entry.disallowedGlobalNames, entry.typePositionGlobals));
      }
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  return { checkedFiles, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkExternalBoundary();
  if (result.violations.length > 0) {
    for (const v of result.violations) {
      console.error(`[external-boundary] ${v.file}:${v.line}:${v.column} ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`external-boundary ok: ${result.checkedFiles} production source files verified (0 violations)`);
}
