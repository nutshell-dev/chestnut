import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const sourceDir = path.resolve(process.cwd(), 'src/foundation/claw-identity');
const forbiddenLifecycleCalls = new Set([
  'write',
  'writeSync',
  'writeAtomic',
  'writeAtomicSync',
  'append',
  'appendSync',
  'mkdir',
  'mkdirSync',
  'ensureDir',
  'ensureDirSync',
  'rm',
  'rmSync',
  'remove',
  'removeSync',
  'unlink',
  'unlinkSync',
  'rename',
  'renameSync',
  'rmdir',
  'rmdirSync',
  'delete',
  'deleteSync',
  'cleanup',
  'prune',
]);

function isAllowedTasksSyncReference(file: string, node: ts.Identifier): boolean {
  if (file === 'claw-files.ts' && ts.isVariableDeclaration(node.parent) && node.parent.name === node) {
    const initializer = node.parent.initializer;
    const literal = initializer !== undefined && ts.isAsExpression(initializer)
      ? initializer.expression
      : initializer;
    return literal !== undefined && ts.isStringLiteral(literal) && literal.text === 'tasks/sync';
  }
  return file === 'index.ts' && ts.isExportSpecifier(node.parent);
}

describe('ClawIdentity public and ownership boundaries', () => {
  it('barrel exports single-claw identity factory, naming constants, and install path primitives', async () => {
    // @verifies ClawIdentity-ENTRY
    const mod = await import('../../../src/foundation/claw-identity/index.js');
    const required = [
      'makeClawId',
      'CLAWSPACE_DIR',
      'TASKS_SYNC_DIR',
      'CLAW_SPEC_FILE',
      'CLAW_MEMORY_FILE',
      'CLAW_IDENTITY_FILE',
      'CLAW_SOUL_FILE',
      'CLAW_USER_FILE',
      'CLAW_AUTH_POLICY_FILE',
      'CLAW_HEARTBEAT_FILE',
      'CONFIG_YAML_FILE',
      'getRelativeClawDir',
      'makeChestnutRoot',
      'resolveChestnutRoot',
      'resolveChestnutRootFromHost',
      'resolveNamedSubrootDir',
      'resolveClawDir',
      'resolveClawConfigPath',
    ];
    expect(required.filter(name => !(name in mod))).toEqual([]);
  });

  it('ClawIdentity only owns the TASKS_SYNC_DIR name and performs no child resource lifecycle management', async () => {
    // @verifies ClawIdentity-OWNER
    const files = fs.readdirSync(sourceDir).filter(file => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];

    for (const file of files) {
      const text = fs.readFileSync(path.join(sourceDir, file), 'utf8');
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && node.text === 'TASKS_SYNC_DIR' && !isAllowedTasksSyncReference(file, node)) {
          violations.push(`${file}: unexpected TASKS_SYNC_DIR reference in ${ts.SyntaxKind[node.parent.kind]}`);
        }
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const calledName = node.expression.name.text;
          if (forbiddenLifecycleCalls.has(calledName)) {
            violations.push(`${file}: forbidden lifecycle call ${calledName}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }

    const mod = await import('../../../src/foundation/claw-identity/index.js');
    for (const [name, value] of Object.entries(mod)) {
      if (name !== 'TASKS_SYNC_DIR' && /sync|clean|prune|retain|gc|purge|delete|remove/i.test(name)
        && typeof value === 'function') {
        violations.push(`index.ts: forbidden lifecycle export ${name}`);
      }
    }

    expect(violations).toEqual([]);
  });
});
