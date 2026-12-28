import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const dir = path.resolve(process.cwd(), 'src/foundation/tool-protocol');
const ALLOWED_INTERNAL_SPECS = new Set(['./types.js', './permission.js']);
const ALLOWED_EXTERNAL_TYPE_SPECS = new Set(['../llm-provider/index.js', '../dialog-store/index.js']);
const ALLOWED_BARREL_EXPORTS = new Set(['ToolProfile', 'ToolDescriptor', 'ToolResult', 'ToolResultArtifact', 'ToolResultOutput', 'CallerSnapshot', 'PermissionChecker', 'GuardedWrite']);
const UPSTREAM_SYMBOLS = new Set(['JSONSchema7', 'ToolUseId', 'makeToolUseId', 'llmProviderProtocol', 'Message', 'ToolDefinition']);
const FORBIDDEN_FRAMEWORK_SYMBOLS = new Set(['Tool', 'ExecContext']);

interface SourceEntry {
  name: string;
  source: ts.SourceFile;
}

function collectSourceFiles(currentDir: string): string[] {
  return fs.readdirSync(currentDir, { withFileTypes: true }).flatMap(entry => {
    const entryPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) return collectSourceFiles(entryPath);
    return entry.isFile() && entry.name.endsWith('.ts') ? [entryPath] : [];
  });
}

function loadSources(): SourceEntry[] {
  return collectSourceFiles(dir).sort().map(file => ({
    name: path.relative(dir, file),
    source: ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true),
  }));
}

function hasExportModifier(stmt: ts.InterfaceDeclaration | ts.TypeAliasDeclaration): boolean {
  return stmt.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
}

describe('ToolProtocol pure-type boundary (phase 2453)', () => {
  it('exports zero runtime values from the barrel', async () => {
    // @verifies ToolProtocol-PUBLIC-SURFACE
    // @verifies ToolProtocol-PURE-TYPE-MODULE
    const mod = await import('../../../src/foundation/tool-protocol/index.js');
    expect(Object.keys(mod)).toEqual([]);
  });

  it('barrel exposes only owned protocol types and never forwards upstream types or namespaces', () => {
    // @verifies ToolProtocol-PUBLIC-SURFACE
    const file = path.join(dir, 'index.ts');
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const violations: string[] = [];
    const exports = new Set<string>();

    for (const stmt of source.statements) {
      if (!ts.isExportDeclaration(stmt)) {
        violations.push(`non-export top-level statement: ${ts.SyntaxKind[stmt.kind]}`);
        continue;
      }
      const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
      if (!ALLOWED_INTERNAL_SPECS.has(spec)) violations.push(`forbidden barrel re-export: ${spec || '(none)'}`);
      if (!stmt.exportClause || !ts.isNamedExports(stmt.exportClause)) {
        violations.push(`barrel export must be named: ${spec || '(none)'}`);
        continue;
      }
      for (const element of stmt.exportClause.elements) {
        const name = element.name.text;
        if (!stmt.isTypeOnly && !element.isTypeOnly) violations.push(`runtime barrel export: ${name}`);
        if (UPSTREAM_SYMBOLS.has(name)) violations.push(`upstream barrel export: ${name}`);
        exports.add(name);
      }
    }

    expect(violations).toEqual([]);
    expect([...exports].sort()).toEqual([...ALLOWED_BARREL_EXPORTS].sort());
  });

  it('internal files never re-export upstream protocol types or namespaces', () => {
    // @verifies ToolProtocol-OWNER-SEPARATION
    const violations: string[] = [];
    for (const { name, source } of loadSources()) {
      if (name === 'index.ts') continue;
      for (const stmt of source.statements) {
        if (ts.isExportDeclaration(stmt)) {
          violations.push(`${name}: internal re-export`);
        } else if ((ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt))
          && hasExportModifier(stmt) && UPSTREAM_SYMBOLS.has(stmt.name.text)) {
          violations.push(`${name}: exported upstream symbol ${stmt.name.text}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('no file in ToolProtocol defines Tool/ExecContext or imports non-whitelisted modules', () => {
    // @verifies ToolProtocol-NO-FRAMEWORK-DEPENDENCY
    const sources = loadSources();
    expect(sources.length).toBeGreaterThan(0);
    const violations: string[] = [];

    for (const { name, source } of sources) {
      for (const stmt of source.statements) {
        if (ts.isImportDeclaration(stmt)) {
          const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
          if (stmt.importClause?.isTypeOnly !== true
            || (!ALLOWED_EXTERNAL_TYPE_SPECS.has(spec) && !ALLOWED_INTERNAL_SPECS.has(spec))) {
            violations.push(`${name}: forbidden import ${spec} (typeOnly=${stmt.importClause?.isTypeOnly})`);
          }
          continue;
        }

        const declarationNames: string[] = [];
        if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)
          || ts.isClassDeclaration(stmt) || ts.isFunctionDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
          if (stmt.name) declarationNames.push(stmt.name.text);
        } else if (ts.isVariableStatement(stmt)) {
          for (const declaration of stmt.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name)) declarationNames.push(declaration.name.text);
          }
        }
        for (const declarationName of declarationNames) {
          if (FORBIDDEN_FRAMEWORK_SYMBOLS.has(declarationName)) {
            violations.push(`${name}: forbidden framework declaration ${declarationName}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('every source file is strictly pure-type with zero top-level runtime statements or load side effects', () => {
    // @verifies ToolProtocol-PURE-TYPE-MODULE
    const violations: string[] = [];
    for (const { name, source } of loadSources()) {
      for (const stmt of source.statements) {
        if (ts.isImportDeclaration(stmt)) {
          if (stmt.importClause?.isTypeOnly !== true) violations.push(`${name}: runtime import`);
        } else if (ts.isExportDeclaration(stmt)) {
          const namedTypeOnly = stmt.exportClause && ts.isNamedExports(stmt.exportClause)
            ? stmt.exportClause.elements.every(element => element.isTypeOnly)
            : false;
          if (!stmt.isTypeOnly && !namedTypeOnly) violations.push(`${name}: runtime export`);
        } else if (!ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) {
          violations.push(`${name}: forbidden top-level ${ts.SyntaxKind[stmt.kind]}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
