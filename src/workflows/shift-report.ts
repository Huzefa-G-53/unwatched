import { addTokenUsage } from '../integrations/omega-runtime.js';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, unlink } from 'node:fs/promises';
import { object } from '../agents/analyst-safety.js';
import { canonicalTimestamp } from './upgrade-memory.js';
import { analystFailureReason } from '../contracts/analyst-diagnostics.js';
import { worktreeFailureMessages } from '../engine/worktree-manager.js';
import { assertShiftRunId, recoveryCandidate } from './shift-state.js';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertStateContainsNoCredentials, atomicStateWrite, stateDirectory, stateFile } from '../integrations/state-files.js';
import { writeMorningReportArtifacts } from '../reports/morning-report.js';
import { readShiftJournalTimeline } from '../reports/report-types.js';
import { quarantineReason, toUpgradeReportEntry } from './upgrade-outcome.js';
import { applyRecordedEvidence } from './shift-evidence.js';
import type { CandidateRecord, MorningReportInput, ShiftTimelineEvent } from '../reports/report-types.js';
import { shiftStateStore } from './shift-state.js';
import type { ShiftRunState } from './shift-state.js';

interface ShiftReportOptions {
  runsRoot: string;
  outside: readonly string[];
  runId?: string;
  outputDir?: string;
  offlineTestEvidence?: boolean;
}

async function loadReportState(options: ShiftReportOptions): Promise<ShiftRunState | undefined> {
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
  return latest;
}

function reportInput(state: ShiftRunState, journal: readonly ShiftTimelineEvent[]): MorningReportInput {
  const endedAt = state.endedAt ?? state.updatedAt;
  const skippedByMemory = state.queue.filter(item => item.outcome === 'SKIPPED_BY_MEMORY').length;
  const skippedWip = state.queue.filter(item => item.status === 'SKIPPED_WIP').length;
  const attempted = state.queue.filter(item => item.status !== 'PENDING' && item.outcome !== 'SKIPPED_BY_MEMORY' && item.status !== 'SKIPPED_WIP');
  const candidates: CandidateRecord[] = state.queue.map(({ candidate, repoKey, pipelineRunId, status, outcome, failureReason, worktreeFailure, analystFailure, analystDeferReason, report, tokenUsage }) => {
    const reason = worktreeFailure ? `${worktreeFailure}: ${worktreeFailureMessages[worktreeFailure]}`
      : analystFailure ? analystFailureReason(analystFailure) : analystDeferReason ?? failureReason ?? (status === 'FAILED' ? quarantineReason(outcome) : undefined);
    return { idempotencyKey: candidate.idempotencyKey, packageName: candidate.packageName, currentVersion: candidate.currentVersion,
      targetVersion: candidate.targetVersion, repoName: report?.repoName ?? repoKey, runId: pipelineRunId, status,
      ...(outcome ? { outcome } : {}), ...(reason ? { reason } : {}), ...(analystFailure ? { analystFailure } : {}), tokenUsage: tokenUsage ?? report?.tokenUsage ?? null };
  });
  const tokenUsage = uniqueTokenUsage(candidates);
  return { shiftId: state.runId, startedAt: state.startedAt, endedAt, durationMs: Date.parse(endedAt) - Date.parse(state.startedAt),
    candidates, runStatus: recoveryCandidate(state) ? 'RECOVERY_REQUIRED' : state.status, ...(!state.endedAt ? { lastRecordedAt: endedAt } : {}),
    reposScanned: state.reposScanned, totalPasses: state.totalPasses, crashRecoveries: state.crashRecoveries,
    zeroChangePassesCount: state.queue.length === 0 ? 1 : 0, candidatesDiscovered: state.queue.length,
    tokenUsage, skippedByMemory, skippedWip, upgradesAttempted: attempted.length, upgradesCompleted: attempted.filter(item => item.status === 'COMPLETED').length,
    upgrades: state.queue.flatMap(item => {
      if (!item.report) return [];
      const { prUrl, evidence, reviewDecision, reviewConfidence, blockerCount, ...summary } = item.report;
      const entry = toUpgradeReportEntry({ ...summary, candidate: item.candidate, baseRef: item.pinnedBaseRef,
        runId: item.pipelineRunId, ...(item.analystFailure ? { analystFailure: item.analystFailure } : {}),
        ...(item.analystDeferReason ? { analystDeferReason: item.analystDeferReason } : {}), ...(prUrl && item.pullNumber ? { pr: { url: prUrl, number: item.pullNumber } } : {}),
        ...(evidence?.sonar ? { sonar: evidence.sonar } : {}), ...(evidence?.probeDigest ? { probeDigest: evidence.probeDigest } : {}) });
      if (!entry) return [];
      if (reviewDecision) {
        entry.reviewerSummary.decision = reviewDecision;
        entry.reviewerSummary.summary = 'Independent review recorded';
      }
      if (reviewConfidence !== undefined) entry.reviewerSummary.confidence = reviewConfidence;
      if (blockerCount !== undefined) entry.reviewerSummary.blockerCount = blockerCount;
      if (evidence) applyRecordedEvidence(entry, evidence);
      return [{ ...entry, pipelineRunId: item.pipelineRunId }];
    }), timeline: [...journal, ...state.timeline.filter(event => event.category !== 'CRASH_RECOVERY')] };
}

async function reportData(options: ShiftReportOptions): Promise<MorningReportInput> {
  const root = await stateDirectory(options.runsRoot);
  if (options.runId) {
    assertShiftRunId(options.runId);
    const directory = await stateDirectory(join(root, options.runId));
    const file = join(directory, 'overnight.json');
    if (await stateFile(file)) return loadOvernightReport(options, options.runId, file);
  }
  const state = await loadReportState(options);
  if (!options.runId) {
    const overnight = await latestOvernight(root);
    if (overnight && (!state || overnight.updatedAt >= state.updatedAt)) return loadOvernightReport(options, overnight.id, overnight.file);
  }
  if (!state) throw new Error('No saved shifts');
  const directory = await stateDirectory(join(root, state.runId));
  const journal = basename(root) === 'runs' && await stateFile(join(directory, 'events.jsonl'))
    ? await readShiftJournalTimeline(dirname(root), [state.runId]) : [];
  return reportInput(state, journal);
}

async function latestOvernight(root: string) {
  let latest: { id: string; file: string; updatedAt: string } | undefined;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(entry.name)) continue;
    const directory = await stateDirectory(join(root, entry.name));
    const file = join(directory, 'overnight.json');
    if (!await stateFile(file)) continue;
    const { updatedAt } = await readOvernightManifest(entry.name, file);
    if (!latest || updatedAt > latest.updatedAt || (updatedAt === latest.updatedAt && entry.name > latest.id)) {
      latest = { id: entry.name, file, updatedAt };
    }
  }
  return latest;
}

export async function readOvernightManifest(runId: string, file: string) {
  return decodeOvernightManifest(runId, object(JSON.parse(await readFile(file, 'utf8'))));
}

function decodeOvernightManifest(runId: string, manifest: Record<string, unknown> | undefined) {
  const startedAt = manifest?.startedAt;
  const endedAt = manifest?.updatedAt;
  const passes: unknown = manifest?.passes;
  if (manifest?.version !== 1 || !canonicalTimestamp(startedAt) || !canonicalTimestamp(endedAt) ||
    !Array.isArray(passes) || passes.length > 86_401 || new Set(passes).size !== passes.length) throw new Error('Invalid overnight state');
  const ids = (passes as unknown[]).map(id => {
    if (typeof id !== 'string' || id === runId) throw new Error('Invalid overnight pass');
    assertShiftRunId(id);
    return id;
  });
  const stop = manifest.stop;
  if (stop != null && stop !== 'DEADLINE' && stop !== 'SHUTDOWN' && stop !== 'CIRCUIT_BREAKER' && stop !== 'RECOVERY_REQUIRED') {
    throw new Error('Invalid overnight end state');
  }
  return { version: 1, startedAt, updatedAt: endedAt, passes: ids, stop: stop ?? null };
}

async function loadOvernightReport(options: ShiftReportOptions, runId: string, file: string): Promise<MorningReportInput> {
  const manifest = object(JSON.parse(await readFile(file, 'utf8')));
  const { startedAt, updatedAt: endedAt, passes, stop } = decodeOvernightManifest(runId, manifest);
  const configured = object(manifest?.policy)?.durationMs;
  const reports: MorningReportInput[] = [];
  for (const id of passes) {
    const state = await (await shiftStateStore(options.runsRoot, id, options.outside)).read();
    if (state) reports.push(reportInput(state, []));
  }
  const sum = (key: 'upgradesAttempted' | 'upgradesCompleted' | 'candidatesDiscovered' | 'skippedByMemory' | 'skippedWip' | 'zeroChangePassesCount') =>
    reports.reduce((total, report) => total + (report[key] ?? 0), 0);
  const candidates = reports.flatMap(report => report.candidates ?? []);
  const tokenUsage = uniqueTokenUsage(candidates);
  const missingPasses = passes.length - reports.length;
  const runStatus = stop === 'CIRCUIT_BREAKER' ? 'FAILED' : stop === 'RECOVERY_REQUIRED' ? 'RECOVERY_REQUIRED'
    : stop === 'SHUTDOWN' ? 'INTERRUPTED' : stop === 'DEADLINE' && !missingPasses ? 'COMPLETED' : 'UNVERIFIED';
  return { shiftId: runId, startedAt, endedAt, durationMs: Date.parse(endedAt) - Date.parse(startedAt),
    candidates, runStatus, missingPasses, ...(stop ? { stopReason: stop } : { lastRecordedAt: endedAt }),
    ...(typeof configured === 'number' && Number.isSafeInteger(configured) && configured > 0 ? { configuredDurationMs: configured } : {}),
    totalPasses: reports.length, reposScanned: Math.max(0, ...reports.map(report => report.reposScanned)), zeroChangePassesCount: sum('zeroChangePassesCount'),
    candidatesDiscovered: sum('candidatesDiscovered'), upgradesAttempted: sum('upgradesAttempted'), upgradesCompleted: sum('upgradesCompleted'),
    skippedByMemory: sum('skippedByMemory'), skippedWip: sum('skippedWip'), tokenUsage,
    upgrades: reports.flatMap(report => report.upgrades), timeline: [
      ...reports.flatMap(report => report.timeline), ...(stop ? [{ timestamp: endedAt, category: stop, message: stop, runId }] : []),
    ],
    crashRecoveries: reports.flatMap(report => report.crashRecoveries) };
}

function uniqueTokenUsage(candidates: readonly CandidateRecord[]) {
  const latest = new Map<string, NonNullable<CandidateRecord['tokenUsage']>>();
  for (const candidate of candidates) if (candidate.tokenUsage) latest.set(candidate.runId, candidate.tokenUsage);
  return [...latest.values()].reduce<MorningReportInput['tokenUsage']>((total, usage) => addTokenUsage(total ?? null, usage), null) ?? null;
}

export async function prepareReportOutput(output: string, outside: readonly string[], probeWrite = false) {
  for (const target of outside) {
    const rel = relative(target, resolve(output));
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) throw new Error('Report directory inside target');
  }
  const outputDir = await stateDirectory(output, true);
  for (const extension of ['md', 'html', 'json']) await stateFile(join(outputDir, `morning-report.${extension}`));
  if (probeWrite) {
    const probe = join(outputDir, `.report-preflight-${randomUUID()}`);
    await atomicStateWrite(probe, '');
    await unlink(probe);
  }
  return outputDir;
}

export async function generateShiftReport(options: ShiftReportOptions) {
  const input = await reportData(options);
  const output = options.outputDir ?? join(options.runsRoot, input.shiftId);
  const outputDir = await prepareReportOutput(output, options.outside);
  assertStateContainsNoCredentials(JSON.stringify(input));
  return writeMorningReportArtifacts({ outputDir, input: options.offlineTestEvidence ? { ...input, offlineTestEvidence: true } : input });
}
