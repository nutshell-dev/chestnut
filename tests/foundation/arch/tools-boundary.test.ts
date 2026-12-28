import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const toolsDir = path.resolve(process.cwd(), 'src/foundation/tools');
const PROTOCOL_TYPES = new Set([
  'ToolProfile', 'ToolDescriptor', 'ToolResult', 'ToolResultArtifact',
  'ToolResultOutput', 'CallerSnapshot', 'PermissionChecker', 'GuardedWrite',
]);
const ALLOWED_CROSS_MODULE_IMPORTS = new Set([
  '../audit/index.js',
  '../clock/index.js',
  '../fs/index.js',
  '../llm-orchestrator/index.js',
  '../llm-provider/index.js',
  '../node-utils/index.js',
  '../process-exec/index.js',
  '../tool-protocol/index.js',
  'zod',
]);

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function walkTsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walkTsFiles(full);
    return entry.isFile() && entry.name.endsWith('.ts') ? [full] : [];
  });
}

describe('Tools module static boundary', () => {
  it('Tools barrel and types file never re-export any ToolProtocol protocol type', () => {
    // @verifies Tools-PROTOCOL-BOUNDARY
    const violations: string[] = [];
    for (const name of ['index.ts', 'types.ts']) {
      const source = parse(path.join(toolsDir, name));
      for (const stmt of source.statements) {
        if (!ts.isExportDeclaration(stmt)) continue;
        const spec = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
          ? stmt.moduleSpecifier.text
          : '';
        if (!stmt.exportClause) {
          if (spec.includes('tool-protocol')) violations.push(`${name}: star re-export from ${spec}`);
          continue;
        }
        if (ts.isNamedExports(stmt.exportClause)) {
          for (const element of stmt.exportClause.elements) {
            for (const candidate of [element.name.text, element.propertyName?.text]) {
              if (candidate && PROTOCOL_TYPES.has(candidate)) {
                violations.push(`${name}: named protocol re-export ${candidate} from ${spec || '(local)'}`);
              }
            }
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('Tools production files only import fixed lower-layer dependencies', () => {
    // @verifies Tools-LAYER-BOUNDARY
    const files = walkTsFiles(toolsDir);
    expect(files).toHaveLength(14);
    const violations: string[] = [];
    for (const file of files) {
      const source = parse(file);
      for (const stmt of source.statements) {
        if ((ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt))
          && stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
          const spec = stmt.moduleSpecifier.text;
          if (!spec.startsWith('./') && !ALLOWED_CROSS_MODULE_IMPORTS.has(spec)) {
            violations.push(`${path.relative(toolsDir, file)}: ${spec}`);
          }
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
