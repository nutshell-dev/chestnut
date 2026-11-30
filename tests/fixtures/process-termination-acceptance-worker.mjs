import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function valueAfter(args, prefix) {
  const match = args.find(argument => argument.startsWith(prefix));
  return match === undefined ? null : match.slice(prefix.length);
}

function writeAt(target, text) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

function main() {
  const [samplePath, ...args] = process.argv.slice(2);
  const sample = JSON.parse(fs.readFileSync(samplePath, 'utf8'));

  if (args.includes('list')) {
    const target = valueAfter(args, '--json=');
    if (target === null) {
      process.stderr.write('worker: missing --json target\n');
      process.exit(3);
    }
    writeAt(target, `${JSON.stringify(sample.scopeFiles, null, 2)}\n`);
    process.stdout.write(sample.scopeStdout ?? `scope ${sample.suite}\n`);
    process.stderr.write(sample.scopeStderr ?? '');
    process.exit(sample.scopeExitCode ?? 0);
  }

  const reportTarget = valueAfter(args, '--outputFile.json=');
  if (reportTarget !== null) writeAt(reportTarget, `${JSON.stringify(sample.report, null, 2)}\n`);

  const hostTemp = process.env.CHESTNUT_HOST_TMPDIR;
  if (hostTemp && sample.actionsText !== undefined) {
    writeAt(
      path.join(hostTemp, 'chestnut-run-fixture', 'scope', 'termination-steps.jsonl'),
      sample.actionsText,
    );
  }
  if (sample.stdoutText !== undefined) process.stdout.write(sample.stdoutText);
  if (sample.stderrText !== undefined) process.stderr.write(sample.stderrText);
  process.exit(sample.childExitCode ?? 0);
}

const isMain = process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) main();
