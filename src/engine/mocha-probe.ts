import { relative, resolve } from 'node:path';
import type { CommandArgs } from './stage-command.js';

const completion = '[nightshift:mocha-complete]';

// Using the installed API bypasses project configuration and Mocha 9's legacy yargs CLI.
export const mochaProbeProgram = `
const resolve = require('node:path').resolve;
const receipt = process.argv.pop();
const Mocha = require(resolve(process.argv[1]));
const probe = resolve(process.argv[2]);
if (!require('node:fs').lstatSync(probe).isFile()) throw new Error('Missing or redirected Mocha probe');
const mocha = new Mocha({ reporter: 'json' });
let loaded = false;
mocha.suite.on('post-require', (_module, file) => { if (resolve(file) === probe) loaded = true; });
mocha.addFile(probe);
mocha.loadFilesAsync().then(() => {
  if (!loaded) throw new Error('Mocha did not load the locked probe');
  mocha.run((failures) => {
    process.stdout.write('\\n${completion}' + receipt + '\\n');
    process.exitCode = failures ? 1 : 0;
  });
}).catch((error) => { console.error(error); process.exitCode = 1; });`;

export function isMochaProbeLauncher(argv: CommandArgs): boolean {
  return argv.length === 5 && argv[1] === '-e' && argv[2] === mochaProbeProgram && argv[3] === 'node_modules/mocha/index.js';
}

export function isMochaProbeCommand(argv: CommandArgs | undefined): boolean {
  return !!argv && (isMochaProbeLauncher(argv) || /^node_modules\/mocha\/bin\/(?:_mocha|mocha(?:\.js)?)$/.test(argv[1] ?? ''));
}

export function normalizeMochaReceipt(stdout: string, receipt: string): string {
  const lines = stdout.replaceAll('\r\n', '\n').split('\n');
  const token = `${completion}${receipt}`;
  const unique = lines.filter(line => line === token).length === 1;
  return lines.map(line => unique && line === token ? completion : line.replaceAll(completion, '[incomplete Mocha probe]')).join('\n');
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function reportFrom(output: string) {
  const text = output.replaceAll('\r\n', '\n');
  const boundary = text.indexOf(`\n${completion}\n`);
  if (boundary < 0 || text.indexOf(`\n${completion}\n`, boundary + 1) >= 0) return undefined;
  // Parse only the report that precedes the verified completion, not later stdout.
  const start = text.lastIndexOf('{\n  "stats": {', boundary);
  if (start < 0) return undefined;
  const end = text.indexOf('\n}', start);
  if (end < 0 || end + 2 > boundary) return undefined;
  try {
    const report = object(JSON.parse(text.slice(start, end + 2)));
    return report && { text, start, end: end + 2, report };
  } catch { return undefined; }
}

export function mochaProbePassed(stdout: string, cwd: string, path: string, names: readonly string[]): boolean {
  const report = reportFrom(stdout)?.report;
  const stats = object(report?.stats);
  const passes: unknown = report?.passes;
  if (!names.length || new Set(names).size !== names.length || !stats || stats.tests !== names.length
    || stats.passes !== names.length || stats.pending !== 0 || stats.failures !== 0
    || !Array.isArray(passes) || passes.length !== names.length
    || !Array.isArray(report?.tests) || report.tests.length !== names.length
    || !Array.isArray(report?.pending) || report.pending.length || !Array.isArray(report?.failures) || report.failures.length) return false;
  const expectedPath = resolve(cwd, path);
  const cases = passes.map((raw: unknown) => object(raw));
  if (cases.some((row) => typeof row?.file !== 'string' || relative(expectedPath, resolve(cwd, row.file)))) return false;
  const byTitle = new Map<string, number>();
  for (const [index, row] of cases.entries()) {
    for (const title of new Set([row?.title, row?.fullTitle])) {
      if (typeof title === 'string') byTitle.set(title, byTitle.has(title) ? -1 : index);
    }
  }
  const matched = new Set<number>();
  for (const name of names) {
    const index = byTitle.get(name);
    if (index === undefined || index < 0 || matched.has(index)) return false;
    matched.add(index);
  }
  return true;
}

/** Remove reporter timing noise without discarding test logs or outcomes. */
export function stableMochaProbeOutput(stdout: string, cwd: string): string {
  const parsed = reportFrom(stdout);
  if (!parsed) return stdout;
  const { text, start, end, report } = parsed;
  const stats = object(report.stats);
  if (stats) for (const key of ['start', 'end', 'duration']) delete stats[key];
  for (const key of ['tests', 'passes', 'failures', 'pending']) {
    const rows = report[key];
    if (!Array.isArray(rows)) continue;
    for (const raw of rows as unknown[]) {
      const row = object(raw);
      if (!row) continue;
      for (const field of ['duration', 'speed']) delete row[field];
      if (typeof row.file === 'string') row.file = relative(cwd, resolve(cwd, row.file)).replaceAll('\\', '/');
    }
  }
  return text.slice(0, start) + JSON.stringify(report, null, 2) + text.slice(end);
}
