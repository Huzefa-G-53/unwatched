import { addTokenUsage } from '../integrations/omega-runtime.js';
import { readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertStateContainsNoCredentials, stateDirectory, stateFile } from '../integrations/state-files.js';
import { writeMorningReportArtifacts } from '../reports/morning-report.js';
import { readShiftJournalTimeline } from '../reports/report-types.js';
import { toUpgradeReportEntry } from './upgrade-outcome.js';
import type { MorningReportInput, ShiftTimelineEvent } from '../reports/report-types.js';
import { shiftStateStore } from './shift-state.js';
import type { ShiftRunState } from './shift-state.js';

interface ShiftReportOptions {
  runsRoot: string;
  outside: readonly string[];
  runId?: string;
  outputDir?: string;
}

async function loadReportState(options: ShiftReportOptions): Promise<ShiftRunState> {
  const root = await stateDirectory(options.runsRoot);
  const load = async (id: string) => (await shiftStateStore(root, id, options.outside)).read();
  if (options.runId !== undefined) {
    const state = await load(options.runId);
    if (!state) throw new Error('Unknown shift run');
    return state;
  }
  const entries = await readdir(root, { withFileTypes: true });
  let latest: ShiftRunState | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.name)) continue;
    const state = await load(entry.name);
    if (state && (!latest || state.startedAt > latest.startedAt || (state.startedAt === latest.startedAt && state.runId > latest.runId))) latest = state;
  }
  if (!latest) throw new Error('No saved shifts');
  return latest;
}

function reportInput(state: ShiftRunState, journal: readonly ShiftTimelineEvent[]): MorningReportInput {
  const endedAt = state.endedAt ?? state.updatedAt;
  const skippedByMemory = state.queue.filter(item => item.outcome === 'SKIPPED_BY_MEMORY').length;
  const skippedWip = state.queue.filter(item => item.status === 'SKIPPED_WIP').length;
  const attempted = state.queue.filter(item => item.status !== 'PENDING' && item.outcome !== 'SKIPPED_BY_MEMORY' && item.status !== 'SKIPPED_WIP');
  const tokenUsage = state.queue.map(item => item.tokenUsage ?? item.report?.tokenUsage ?? null).reduce(addTokenUsage, null);
  return { shiftId: state.runId, startedAt: state.startedAt, endedAt, durationMs: Date.parse(endedAt) - Date.parse(state.startedAt),
    reposScanned: state.reposScanned, totalPasses: state.totalPasses, crashRecoveries: state.crashRecoveries,
    zeroChangePassesCount: state.queue.length === 0 ? 1 : 0, candidatesDiscovered: state.queue.length,
    tokenUsage, skippedByMemory, skippedWip, upgradesAttempted: attempted.length, upgradesCompleted: attempted.filter(item => item.status === 'COMPLETED').length,
    upgrades: state.queue.flatMap(item => {
      if (!item.report) return [];
      const { prUrl, verifiedPromotion, reviewDecision, reviewConfidence, blockerCount, ...summary } = item.report;
      const entry = toUpgradeReportEntry({ ...summary, candidate: item.candidate, baseRef: item.pinnedBaseRef,
        runId: item.pipelineRunId, ...(prUrl && item.pullNumber ? { pr: { url: prUrl, number: item.pullNumber } } : {}) });
      if (!entry) return [];
      if (reviewDecision) {
        entry.reviewerSummary.decision = reviewDecision;
        entry.reviewerSummary.summary = 'Independent review recorded';
      }
      if (reviewConfidence !== undefined) entry.reviewerSummary.confidence = reviewConfidence;
      if (blockerCount !== undefined) entry.reviewerSummary.blockerCount = blockerCount;
      if (verifiedPromotion) {
        entry.sonarGate = { status: 'OK', analyzedHeadSha: entry.headSha, matchesExpectedHead: true };
        entry.antiCheatPassed = true;
        entry.reviewerSummary.canPromoteToReady = true;
      }
      return [entry];
    }), timeline: [...journal, ...state.timeline.filter(event => event.category !== 'CRASH_RECOVERY')] };
}

export async function generateShiftReport(options: ShiftReportOptions) {
  const state = await loadReportState(options);
  const output = options.outputDir ?? join(options.runsRoot, state.runId);
  for (const target of options.outside) {
    const rel = relative(target, resolve(output));
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) throw new Error('Report directory inside target');
  }
  const outputDir = await stateDirectory(output, true);
  for (const extension of ['md', 'html', 'json']) await stateFile(join(outputDir, `morning-report.${extension}`));
  const root = await stateDirectory(options.runsRoot);
  const directory = await stateDirectory(join(root, state.runId));
  const journal = basename(root) === 'runs' && await stateFile(join(directory, 'events.jsonl'))
    ? await readShiftJournalTimeline(dirname(root), [state.runId]) : [];
  const input = reportInput(state, journal);
  assertStateContainsNoCredentials(JSON.stringify(input));
  return writeMorningReportArtifacts({ outputDir, input });
}
