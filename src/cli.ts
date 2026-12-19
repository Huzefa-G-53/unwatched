import { parseArgs } from 'node:util';
import { loadConfig } from './config/loader.js';
import { oneOf } from './contracts/validation.js';
import { COMMANDS, Journal } from './runs/journal.js';
import type { RunEvent } from './runs/journal.js';

const usage = 'Usage: npm start -- <status|discover|run> [--dry-run] | <resume|report> <runId>';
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

export async function runCli(args: string[], cwd = process.cwd()): Promise<string> {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    'dry-run': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help && positionals.length === 0) return usage;
  const [name, runId] = positionals;
  const command = parseCommand(name, 'command');
  if (command === 'resume' || command === 'report') {
    if (runId === undefined || positionals.length !== 2 || values['dry-run']) throw new Error(usage);
    return inspectRun(command, Journal.open(cwd, runId));
  }
  if (positionals.length !== 1) throw new Error(usage);
  const config = await loadConfig({ cwd, dryRun: values['dry-run'] ?? false });
  const journal = await Journal.create(cwd);
  await journal.append(command, 'stub_completed', config.repos.length);
  return `${messages[command]} (${config.repos.length} repositories from ${config.repoSource}). Run: ${journal.runId}`;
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
    '- No migrations, PRs, or SonarQube checks were executed.', '',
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
