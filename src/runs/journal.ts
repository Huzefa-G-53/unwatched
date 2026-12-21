import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { count, matches, oneOf, record, timestamp } from '../contracts/validation.js';
import type { UpgradeCandidate } from '../contracts/schemas.js';
import { stateDirectory, stateFile } from '../integrations/state-files.js';

export const COMMANDS = ['status', 'discover', 'run', 'resume', 'report', 'doctor'] as const;
const EVENT_TYPES = ['stub_completed', 'report_written', 'discovery_started', 'discovery_completed', 'discovery_partial', 'doctor_completed'] as const;
const EVENTS_FILE = 'events.jsonl';

export interface RunEvent {
  timestamp: string;
  runId: string;
  command: (typeof COMMANDS)[number];
  type: (typeof EVENT_TYPES)[number];
  repoCount: number;
}

const legacyRunId = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[a-f0-9]{8}$/;
const parseRunId = matches(legacyRunId, 'a generated run ID');

export function isLegacyRunId(id: string): boolean { return legacyRunId.test(id); }
const parseEvent = record<RunEvent>({
  timestamp,
  runId: parseRunId,
  command: oneOf(COMMANDS),
  type: oneOf(EVENT_TYPES),
  repoCount: count,
});

function readEvent(line: string, index: number, runId: string): RunEvent {
  const path = `${EVENTS_FILE} line ${index + 1}`;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (error) {
    throw new Error(`${path}: invalid JSON`, { cause: error });
  }
  const event = parseEvent(raw, path);
  if (event.runId !== runId) throw new Error(`${path}: mismatched runId`);
  return event;
}

export class Journal {
  private constructor(public readonly runId: string, private readonly directory: string) {}

  static async create(cwd: string): Promise<Journal> {
    const stamp = new Date().toISOString().replaceAll(':', '-');
    const runId = `${stamp}-${randomUUID().slice(0, 8)}`;
    const root = await stateDirectory(join(cwd, 'runs'), true);
    const directory = join(root, runId);
    await mkdir(directory);
    return new Journal(runId, directory);
  }

  static open(cwd: string, id: string): Journal {
    const runId = parseRunId(id, 'runId');
    return new Journal(runId, join(cwd, 'runs', runId));
  }

  async append(command: RunEvent['command'], type: RunEvent['type'], repoCount: number): Promise<void> {
    const event: RunEvent = { timestamp: new Date().toISOString(), runId: this.runId, command, type, repoCount };
    const file = join(await stateDirectory(this.directory), EVENTS_FILE);
    await stateFile(file);
    await appendFile(file, `${JSON.stringify(event)}\n`, 'utf8');
  }

  /** Upgrade receipts are separate from the frozen CLI/report event stream. */
  async appendUpgradeMilestone(phase: string, outside: readonly string[]): Promise<void> {
    if (!['WORKTREE_READY', 'ANALYST_COMPLETED', 'ENGINEER_COMPLETED', 'PR_LIFECYCLE_COMPLETED',
      'DIAGNOSIS_COMPLETED', 'PIPELINE_FINALIZED'].includes(phase)) throw new Error('Invalid upgrade milestone');
    const directory = await stateDirectory(this.directory);
    for (const root of outside) {
      const fromRoot = relative(root, directory);
      if (!fromRoot || (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`))) throw new Error('Milestone stream inside target');
    }
    const path = join(directory, 'upgrade-milestones.jsonl');
    await stateFile(path);
    await appendFile(path, `${JSON.stringify({ timestamp: new Date().toISOString(), runId: this.runId, phase })}\n`, 'utf8');
  }

  async read(): Promise<RunEvent[]> {
    let contents: string;
    try {
      const file = join(await stateDirectory(this.directory), EVENTS_FILE);
      if (!await stateFile(file)) throw new Error('Legacy journal is missing');
      contents = await readFile(file, 'utf8');
    } catch (error) {
      throw new Error(`Could not read events for run ${this.runId}`, { cause: error });
    }
    if (!contents.trim()) throw new Error(`Run ${this.runId} has no events`);
    return contents.trimEnd().split(/\r?\n/).map((line, index) => readEvent(line, index, this.runId));
  }

  async writeDiscovery(candidates: readonly UpgradeCandidate[]): Promise<void> {
    await writeFile(join(this.directory, 'discovered.json'), `${JSON.stringify(candidates, null, 2)}\n`, { flag: 'wx' });
  }

  async writeReport(contents: string): Promise<void> {
    const file = join(await stateDirectory(this.directory), 'morning-report.md');
    await stateFile(file);
    await writeFile(file, contents, 'utf8');
  }
}
