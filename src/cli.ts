import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from './config/loader.js';
import type { TargetRepoConfig, UpgradeCandidate } from './contracts/schemas.js';
import { oneOf } from './contracts/validation.js';
import { compareCandidates, discoverDependencies } from './engine/discovery.js';
import type { PreflightOptions } from './integrations/preflight.js';
import { COMMANDS, Journal } from './runs/journal.js';
import type { RunEvent } from './runs/journal.js';

const usage = 'Usage: npm start -- <status|discover|run> [--dry-run] | run [--only PACKAGE[@VERSION]] [--duration 6h [--interval 15m] [--log-file PATH]] | <resume|report> <runId> | doctor [--dry-run | --live]';
const parseCommand = oneOf(COMMANDS);
const messages = {
  status: 'Configuration valid',
  discover: 'Discovery stub: no registries queried',
  run: 'Run stub: no upgrades attempted',
} as const;

function firstEvent(events: RunEvent[]): RunEvent {
  const first = events[0];
  if (!first) throw new Error('Run has no execution records');
  return first;
}

export async function runCli(
  args: string[], cwd = process.cwd(), discover = discoverDependencies, preflight?: PreflightOptions,
): Promise<string> {
  const shift = await (await import('./shift-cli.js')).dispatchShiftCli(args, cwd, discover);
  if (shift !== undefined) return shift;
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    'dry-run': { type: 'boolean' }, live: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help && positionals.length === 0) return usage;
  const [name, runId] = positionals;
  const command = parseCommand(name, 'command');
  if (values.live && command !== 'doctor') throw new Error(usage);
  if (command === 'doctor') {
    if (values.help) return usage;
    if (positionals.length !== 1 || (values.live && values['dry-run'])) throw new Error(usage);
    return runDoctor(cwd, values.live ?? false, values['dry-run'] ?? false, preflight);
  }
  if (command === 'resume' || command === 'report') {
    if (runId === undefined || positionals.length !== 2 || values['dry-run']) throw new Error(usage);
    return inspectRun(command, Journal.open(cwd, runId));
  }
  if (positionals.length !== 1) throw new Error(usage);
  const config = await loadConfig({ cwd, dryRun: values['dry-run'] ?? false });
  const journal = await Journal.create(cwd);
  if (command === 'discover' && !config.dryRun) return runDiscovery(config.repos, cwd, journal, discover);
  await journal.append(command, 'stub_completed', config.repos.length);
  return `${messages[command]} (${config.repos.length} repositories from ${config.repoSource}). Run: ${journal.runId}`;
}

async function runDoctor(cwd: string, live: boolean, dryRun: boolean, dependencies: PreflightOptions | undefined): Promise<string> {
  const { formatPreflight, runPreflight } = await import('./integrations/preflight.js');
  const { checks, repoCount } = await runPreflight(cwd, { live, dryRun }, dependencies);
  let runId: string;
  try {
    const journal = await Journal.create(cwd);
    await journal.append('doctor', 'doctor_completed', repoCount);
    runId = journal.runId;
  } catch {
    throw new Error(`${formatPreflight(checks)}\nFAIL: Could not write the doctor journal`);
  }
  const output = `${formatPreflight(checks)}\nRun: ${runId}`;
  if (checks.some(({ status }) => status === 'fail')) throw new Error(output);
  return output;
}

function discoveryTable(candidates: UpgradeCandidate[]): string {
  return [
    'Repository\tPackage\tCurrent\tLatest\tAdvisories\tPriority',
    ...candidates.map((item) => [item.repoId, item.packageName, item.currentVersion, item.targetVersion, item.advisoryCount, item.priorityScore].join('\t')),
  ].join('\n');
}

async function runDiscovery(repos: TargetRepoConfig[], cwd: string, journal: Journal, discover: typeof discoverDependencies): Promise<string> {
  await journal.append('discover', 'discovery_started', repos.length);
  const candidates: UpgradeCandidate[] = [];
  const failures: string[] = [];
  for (const repo of repos) {
    try {
      candidates.push(...await discover({ ...repo, localPath: resolve(cwd, repo.localPath) }));
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'Unknown discovery error';
      failures.push(`${repo.id}: ${reason}`);
    }
  }
  candidates.sort(compareCandidates);
  await journal.writeDiscovery(candidates);
  await journal.append('discover', failures.length ? 'discovery_partial' : 'discovery_completed', repos.length);
  const summary = `${candidates.length} candidate(s) across ${repos.length - failures.length}/${repos.length} repositories. Run: ${journal.runId}`;
  const output = candidates.length ? `${discoveryTable(candidates)}\n${summary}` : summary;
  if (failures.length) throw new Error(`${output}\nDiscovery failures:\n${failures.join('\n')}`);
  return output;
}

async function inspectRun(command: 'resume' | 'report', journal: Journal): Promise<string> {
  const events = await journal.read();
  const first = firstEvent(events);
  if (command === 'resume') {
    await journal.append(command, 'stub_completed', first.repoCount);
    return `Resume stub: inspected ${events.length} event(s), no workflow replay. Run: ${journal.runId}`;
  }
  const stubCount = events.filter((event) => event.type === 'stub_completed').length;
  await journal.writeReport([
    `# Morning report: ${journal.runId}`, '',
    `- Started: ${first.timestamp}`,
    `- Repositories configured: ${first.repoCount}`,
    `- Stub commands recorded: ${stubCount}`,
    first.type === 'doctor_completed'
      ? '- Doctor preflight recorded. No migrations or PRs were executed.'
      : '- No migrations, PRs, or SonarQube checks were executed.', '',
  ].join('\n'));
  await journal.append(command, 'report_written', first.repoCount);
  return `Report written to runs/${journal.runId}/morning-report.md`;
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  try {
    console.log(await runCli(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Unexpected CLI error');
    process.exitCode = 1;
  }
}
