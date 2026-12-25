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
];

export const FORBIDDEN_EXTERNAL_MODULES = new Set([
  'fs', 'node:fs',
  'fs/promises', 'node:fs/promises',
  'os', 'node:os',
  'child_process', 'node:child_process',
  'net', 'node:net',
  'crypto', 'node:crypto',
  'chokidar',
  '@earendil-works/pi-ai',
]);

export const FORBIDDEN_PROCESS_MEMBERS = new Set([
  'platform',
  'on',
  'once',
  'off',
  'addListener',
  'removeListener',
  'prependListener',
  'prependOnceListener',
  'removeAllListeners',
]);

const PROCESS_CANDIDATE_RE = /\bprocess\b/i;

function toPosixRelative(repoRoot, fileName) {
  return path.relative(repoRoot, path.resolve(fileName)).split(path.sep).join('/');
}

function isCheckedL1OrProductionFile(relPath) {
  return relPath.startsWith('src/')
    && !relPath.endsWith('.d.ts')
    && !L1_MODULE_PREFIXES.some(prefix => relPath.startsWith(prefix));
}

function positionOf(sourceFile, node) {
  const pos = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: pos.line + 1, column: pos.character + 1 };
}

export function collectModuleViolations(sourceFile, relPath, forbiddenModules = FORBIDDEN_EXTERNAL_MODULES) {
  const violations = [];
  const record = (node, kind, target) => {
    if (!forbiddenModules.has(target)) return;
    const { line, column } = positionOf(sourceFile, node);
    violations.push({
      file: relPath,
      line,
      column,
      kind,
      target,
      message: `L2+ source must not reference external module '${target}' via ${kind}; use L1 boundary APIs`,
    });
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, 'import', node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node, 'export-from', node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      record(node, 'import-type-node', node.argument.literal.text);
    } else if (ts.isExternalModuleReference(node) && node.expression && ts.isStringLiteral(node.expression)) {
      record(node, 'import-equals-require', node.expression.text);
    } else if (ts.isCallExpression(node) && node.arguments && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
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

export function collectProcessMemberViolations(sourceFile, relPath, checker, forbiddenMembers) {
  const violations = [];
  if (!forbiddenMembers || forbiddenMembers.size === 0) return violations;

  const processSymbol = checker.resolveName('process', sourceFile, ts.SymbolFlags.Value, false);
  if (!processSymbol) return violations;
  const processType = checker.getTypeOfSymbolAtLocation(processSymbol, sourceFile);

  const processSymbolFqn = processType.symbol ? checker.getFullyQualifiedName(processType.symbol) : undefined;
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

  const record = (node, memberName) => {
    if (!forbiddenMembers.has(memberName)) return;
    const { line, column } = positionOf(sourceFile, node);
    violations.push({
      file: relPath,
      line,
      column,
      kind: 'process-member',
      target: `process.${memberName}`,
      message: `L2+ source must not access NodeJS.Process member '${memberName}'; use L1 boundary APIs`,
    });
  };

  const findBindingInitializer = (bindingPattern) => {
    for (let current = bindingPattern.parent; current; current = current.parent) {
      if (ts.isVariableDeclaration(current) && current.name === bindingPattern) {
        return current.initializer;
      }
      if (ts.isVariableDeclaration(current) || ts.isSourceFile(current)) return undefined;
    }
    return undefined;
  };

  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name)) {
      if (forbiddenMembers.has(node.name.text)
        && isProcessType(checker.getTypeAtLocation(node.expression))) {
        record(node, node.name.text);
      }
    } else if (ts.isElementAccessExpression(node)
      && node.argumentExpression
      && ts.isStringLiteral(node.argumentExpression)
      && forbiddenMembers.has(node.argumentExpression.text)) {
      if (isProcessType(checker.getTypeAtLocation(node.expression))) {
        record(node, node.argumentExpression.text);
      }
    } else if (ts.isObjectBindingPattern(node)) {
      const initializer = findBindingInitializer(node);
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

export function checkL2Boundary({
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  extraFiles,
  forbiddenModules = FORBIDDEN_EXTERNAL_MODULES,
  forbiddenProcessMembers = FORBIDDEN_PROCESS_MEMBERS,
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

  const processMembersActive = Boolean(forbiddenProcessMembers && forbiddenProcessMembers.size > 0);
  const targetFiles = onlyExtraFiles
    ? [...extraMap.keys()]
    : [...new Set([...parsed.fileNames, ...extraMap.keys()])];

  const violations = [];
  let checkedFiles = 0;
  const processCandidateFiles = [];

  for (const abs of targetFiles) {
    const rel = toPosixRelative(repoRoot, abs);
    if (!isCheckedL1OrProductionFile(rel)) continue;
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
    if (processMembersActive && PROCESS_CANDIDATE_RE.test(content)) {
      processCandidateFiles.push(abs);
    }
  }

  if (processMembersActive && processCandidateFiles.length > 0) {
    const baseHost = ts.createCompilerHost(compilerOptions);
    const virtualSourceCache = new Map();
    const host = {
      ...baseHost,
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
      rootNames: processCandidateFiles,
      options: { ...compilerOptions, noResolve: false },
      host,
    });
    const checker = program.getTypeChecker();
    const candidateSet = new Set(processCandidateFiles);

    for (const sourceFile of program.getSourceFiles()) {
      if (!candidateSet.has(path.resolve(sourceFile.fileName))) continue;
      const rel = toPosixRelative(repoRoot, sourceFile.fileName);
      violations.push(...collectProcessMemberViolations(sourceFile, rel, checker, forbiddenProcessMembers));
    }
  }

  violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
  return { checkedFiles, violations };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = checkL2Boundary();
  if (result.violations.length > 0) {
    for (const v of result.violations) {
      console.error(`[l2-boundary] ${v.file}:${v.line}:${v.column} ${v.message}`);
    }
    process.exit(1);
  }
  console.log(`l2-boundary ok: ${result.checkedFiles} non-L1 source files verified (0 violations)`);
}
