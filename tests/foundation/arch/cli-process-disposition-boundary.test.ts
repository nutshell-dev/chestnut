/**
 * phase 2280 B06: the CLI must not terminate daemons through L1 primitives.
 * Daemon disposition is authorized and executed by the resource owner (PM); the
 * CLI only passes the resolved owner location and user intent.
 */
import fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const CLI_SRC = path.join(process.cwd(), 'src', 'cli');
const FORBIDDEN_SURFACES = [
  'terminateProcessTarget',
  'terminateProcessRef',
  'beforeSignal',
];

function listTypeScriptFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listTypeScriptFiles(absolute));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(absolute);
  }
  return files;
}

describe('CLI daemon disposition boundary', () => {
  it('does not import or invoke L1 terminate/beforeSignal surfaces', () => {
    const violations: string[] = [];
    for (const file of listTypeScriptFiles(CLI_SRC)) {
      const content = fs.readFileSync(file, 'utf8');
      for (const surface of FORBIDDEN_SURFACES) {
        if (content.includes(surface)) {
          violations.push(`${path.relative(process.cwd(), file)}: ${surface}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it('routes daemon cleanup through the PM reconcile capability', () => {
    const stopSource = fs.readFileSync(path.join(CLI_SRC, 'commands', 'stop.ts'), 'utf8');
    expect(stopSource).toContain('reconcileProcesses(');
    expect(stopSource).toContain("selection: 'retired'");
    expect(stopSource).not.toContain('findProcessesSyncForCli');
  });
});
