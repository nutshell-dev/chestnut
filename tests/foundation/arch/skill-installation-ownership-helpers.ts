/**
 * Phase 2304 Step G：安装协议归属守卫共享工具（非测试文件，不占 arch line ratchet）。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

export const ROOT = process.cwd();
export const SRC = path.join(ROOT, 'src');
export const SKILL_SYSTEM_DIR = path.join(SRC, 'foundation', 'skill-system');
export const SKILL_COMMAND = path.join(SRC, 'cli', 'commands', 'skill.ts');
export const BARREL = path.join(SKILL_SYSTEM_DIR, 'index.ts');
export const PROTOCOL_FILE = path.join(SKILL_SYSTEM_DIR, 'installation-protocol.ts');

export function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && full.endsWith('.ts') && !full.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

export function sourceOf(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true);
}

export function moduleSpecifiers(file: string): string[] {
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)
      && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0] !== undefined && ts.isStringLiteral(node.arguments[0])) {
      out.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceOf(file));
  return out;
}

export function resolveLocal(file: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const resolved = path.resolve(path.dirname(file), specifier).replace(/\.js$/, '.ts');
  if (fs.existsSync(resolved)) return resolved;
  const asIndex = path.join(path.dirname(resolved), 'index.ts');
  return fs.existsSync(asIndex) ? asIndex : resolved;
}

export function isInside(file: string, dir: string): boolean {
  const relative = path.relative(dir, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

export function namedFunctionText(file: string, name: string): string {
  const sf = sourceOf(file);
  let text: string | undefined;
  const visit = (node: ts.Node): void => {
    if (text !== undefined) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      text = node.getText(sf);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (text === undefined) throw new Error(`function ${name} not found in ${file}`);
  return text;
}

export function barrelExportedNames(): Set<string> {
  const sf = sourceOf(BARREL);
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const element of node.exportClause.elements) names.add(element.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

export const SOURCE_FILES = walk(SRC);
