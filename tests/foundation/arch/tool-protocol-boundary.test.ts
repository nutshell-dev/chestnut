import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const dir = path.resolve(process.cwd(), 'src/foundation/tool-protocol');
const allowedSpecs = new Set(['../llm-provider/index.js', '../dialog-store/index.js', './types.js', './permission.js']);

describe('ToolProtocol pure-type boundary (phase 2435)', () => {
  it('exports zero runtime values from the barrel', async () => {
    // @verifies ToolProtocol-PUBLIC-SURFACE
    // @verifies ToolProtocol-PURE-TYPE-MODULE
    const mod = await import('../../../src/foundation/tool-protocol/index.js');
    expect(Object.keys(mod)).toEqual([]);
  });

  it('keeps all imports/exports type-only and free of framework or node dependencies', () => {
    // @verifies ToolProtocol-PURE-TYPE-MODULE
    // @verifies ToolProtocol-NO-FRAMEWORK-DEPENDENCY
    const files = fs.readdirSync(dir).filter(file => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      for (const stmt of source.statements) {
        if (ts.isImportDeclaration(stmt)) {
          const spec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
          if (stmt.importClause?.isTypeOnly !== true || !allowedSpecs.has(spec)) {
            violations.push(`${file}: import ${spec} (typeOnly=${stmt.importClause?.isTypeOnly})`);
          }
        } else if (ts.isExportDeclaration(stmt)) {
          const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : '';
          const namedTypeOnly = stmt.exportClause && ts.isNamedExports(stmt.exportClause)
            ? stmt.exportClause.elements.every(el => el.isTypeOnly)
            : false;
          if ((!stmt.isTypeOnly && !namedTypeOnly) || (spec !== '' && !allowedSpecs.has(spec))) {
            violations.push(`${file}: export ${spec} (typeOnly=${stmt.isTypeOnly || namedTypeOnly})`);
          }
        } else if (stmt.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
          && !ts.isInterfaceDeclaration(stmt) && !ts.isTypeAliasDeclaration(stmt)) {
          violations.push(`${file}: non-export-declaration runtime export`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
