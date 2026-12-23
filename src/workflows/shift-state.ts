import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { decodeAnalystDeferReason, decodeAnalystFailure } from '../contracts/analyst-diagnostics.js';
import type { AnalystFailureEvidence } from '../contracts/analyst-diagnostics.js';
import { isCommit } from '../agents/analyst-safety.js';
import { MAX_RETRIES, REVIEW_OUTCOMES, WIP_CAP, parseUpgradeCandidate } from '../contracts/schemas.js';
import { upgradeKey } from '../engine/upgrade-identity.js';
import { isWorktreeFailure } from '../engine/worktree-manager.js';
import type { WorktreeFailure } from '../engine/worktree-manager.js';
import { assertStateContainsNoCredentials, atomicStateWrite, stateDirectory, stateFile } from '../integrations/state-files.js';
import type { CrashRecovery, ShiftTimelineEvent } from '../reports/report-types.js';
import { validProcessIdentity } from '../engine/process-identity.js';
import { withWorkflowLease } from './pr-lifecycle-journal.js';
import type { PlannedUpgrade } from './shift-discovery.js';
import { quarantineReason, reportStatuses } from './upgrade-outcome.js';
import { decodeUpgradeEvidence } from './shift-evidence.js';
import { parseTokenUsage } from '../integrations/omega-runtime.js';
import type { TokenUsage } from '../integrations/omega-runtime.js';
import type { UpgradeReportStatus } from '../reports/report-types.js';
import { canonicalTimestamp, validatedPrUrl } from './upgrade-memory.js';

const modes = ['publish', 'local-only', 'dry-run'] as const;
const states = ['RUNNING', 'COMPLETED', 'FAILED'] as const;
const itemStates = ['PENDING', 'IN_PROGRESS', 'COMPLETED', 'SKIPPED_WIP', 'FAILED'] as const;

export interface ShiftQueueItem extends PlannedUpgrade {
  pipelineRunId: string;
  status: typeof itemStates[number];
  outcome?: string;
  failureReason?: string;
  worktreeFailure?: WorktreeFailure;
  analystFailure?: AnalystFailureEvidence;
  analystDeferReason?: string;
  pullNumber?: number;
  checkpointBinding?: string;
  tokenUsage?: TokenUsage;
  report?: { status: UpgradeReportStatus; repoName: string; recordedAt: string; durationMs?: number; tokenUsage?: TokenUsage; attemptsUsed: number; headSha: string | null; prUrl?: string; verifiedPromotion?: true; evidence?: ReturnType<typeof decodeUpgradeEvidence>; reviewDecision?: typeof REVIEW_OUTCOMES[number]; reviewConfidence?: number; blockerCount?: number };
}

export interface ShiftRunState {
  version: 1;
  configBinding: string;
  ignoreMemory: boolean;
  runId: string;
  status: typeof states[number];
  ownerPid: number;
  recordedUptimeSec?: number;
  processStartTime?: string | null;
  startedAt: string;
  updatedAt: string;
  endedAt?: string;
  mode: typeof modes[number];
  reposScanned: number;
  totalPasses: number;
  wipCap: number;
  maxRetries: number;
  queue: ShiftQueueItem[];
  crashRecoveries: CrashRecovery[];
  timeline: ShiftTimelineEvent[];
}

export function recoveryCandidate(state: ShiftRunState): ShiftQueueItem | undefined {
  return state.queue.find(item => item.status === 'IN_PROGRESS' && item.outcome === 'RECOVERY_REQUIRED');
}

export function assertShiftRunId(value: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(value) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(value)) {
    throw new Error('Invalid shift run ID');
  }
}

function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid shift manifest');
  return value as Record<string, unknown>;
}

function exact(row: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(row).some(key => !allowed.includes(key))) throw new Error('Unknown shift manifest field');
}

function reportSummary(value: unknown): NonNullable<ShiftQueueItem['report']> {
  const row = object(value);
  exact(row, ['status', 'repoName', 'recordedAt', 'durationMs', 'tokenUsage', 'attemptsUsed', 'headSha', 'prUrl', 'verifiedPromotion', 'evidence', 'reviewDecision', 'reviewConfidence', 'blockerCount']);
  const decision = REVIEW_OUTCOMES.find(entry => entry === row.reviewDecision);
  const confidence = row.reviewConfidence;
  const blockers = row.blockerCount;
  if ((row.reviewDecision !== undefined && !decision) || (confidence !== undefined &&
    (typeof confidence !== 'number' || !Number.isFinite(confidence) || confidence < 0 || confidence > 1)) ||
    (blockers !== undefined && !integer(blockers))) throw new Error('Invalid shift reviewer evidence');
  const status = reportStatuses.find(entry => entry === row.status);
  const tokenUsage = parseTokenUsage(row.tokenUsage);
  if (row.tokenUsage != null && !tokenUsage) throw new Error('Invalid upgrade token usage');
  const durationMs = row.durationMs;
  if (durationMs !== undefined && (typeof durationMs !== 'number' || !integer(durationMs))) throw new Error('Invalid upgrade duration');
  const prUrl = validatedPrUrl(row.prUrl);
  if (!status || typeof row.repoName !== 'string' || row.repoName.length > 200 || !canonicalTimestamp(row.recordedAt) ||
    typeof row.attemptsUsed !== 'number' || !integer(row.attemptsUsed, 0, MAX_RETRIES) ||
    (row.headSha !== null && !isCommit(row.headSha)) || (row.prUrl !== undefined && !prUrl)) throw new Error('Invalid shift report summary');
  if (row.verifiedPromotion !== undefined && (row.verifiedPromotion !== true || status !== 'PROMOTED_READY' || !prUrl || !isCommit(row.headSha))) {
    throw new Error('Invalid verified promotion summary');
  }
  return { status, repoName: row.repoName, recordedAt: row.recordedAt, attemptsUsed: row.attemptsUsed, headSha: row.headSha,
    ...(durationMs === undefined ? {} : { durationMs }), ...(tokenUsage ? { tokenUsage } : {}), ...(decision ? { reviewDecision: decision } : {}), ...(typeof confidence === 'number' ? { reviewConfidence: confidence } : {}),
    ...(typeof blockers === 'number' ? { blockerCount: blockers } : {}),
    ...(prUrl ? { prUrl } : {}), ...(row.verifiedPromotion === true ? { verifiedPromotion: true } : {}),
    ...(row.evidence === undefined ? {} : { evidence: decodeUpgradeEvidence(row.evidence) }) };
}

function item(value: unknown, id: string, index: number): ShiftQueueItem {
  const row = object(value);
  exact(row, ['repoKey', 'candidate', 'pinnedBaseRef', 'pipelineRunId', 'status', 'outcome', 'failureReason', 'worktreeFailure', 'analystFailure', 'analystDeferReason', 'pullNumber', 'report', 'checkpointBinding', 'tokenUsage']);
  const tokenUsage = parseTokenUsage(row.tokenUsage);
  if (row.tokenUsage != null && !tokenUsage) throw new Error('Invalid queue token usage');
  const checkpoint = row.checkpointBinding;
  if (checkpoint !== undefined && (typeof checkpoint !== 'string' || !/^[a-f0-9]{64}$/.test(checkpoint))) throw new Error('Invalid shift checkpoint binding');
  if (row.pullNumber !== undefined && !integer(row.pullNumber, 1)) throw new Error('Invalid shift pull request');
  const candidate = parseUpgradeCandidate(row.candidate, 'shift candidate');
  exact(object(row.candidate), Object.keys(candidate));
  const status = itemStates.find(entry => entry === row.status);
  if (!status || row.repoKey !== candidate.repoId || !isCommit(row.pinnedBaseRef) || row.pipelineRunId !== `${id}-${index + 1}` ||
    candidate.idempotencyKey !== upgradeKey(candidate.repoId, candidate.packageName, candidate.targetVersion) ||
    (row.outcome !== undefined && (typeof row.outcome !== 'string' || !/^[A-Z_]{1,64}$/.test(row.outcome)))) {
    throw new Error('Invalid shift queue item');
  }
  const failureReason = row.failureReason;
  if (failureReason !== undefined && (typeof failureReason !== 'string' || status !== 'FAILED' || failureReason !== quarantineReason(row.outcome))) {
    throw new Error('Invalid shift quarantine reason');
  }
  const worktreeFailure = row.worktreeFailure;
  if (worktreeFailure !== undefined && (!isWorktreeFailure(worktreeFailure) || status !== 'IN_PROGRESS' || row.outcome !== 'RECOVERY_REQUIRED')) {
    throw new Error('Invalid worktree recovery reason');
  }
  const analystFailure = row.analystFailure === undefined ? undefined : decodeAnalystFailure(row.analystFailure);
  const analystDeferReason = decodeAnalystDeferReason(row.analystDeferReason);
  if ((row.analystDeferReason !== undefined && (!analystDeferReason || row.outcome !== 'DEFERRED' || status !== 'COMPLETED')) ||
    (row.outcome === 'ANALYST_FAILED' && !analystFailure) || (analystFailure && (analystFailure.safelyIsolated
      ? status !== 'FAILED' || !['ANALYST_FAILED', 'CANDIDATE_TIMEOUT'].includes(String(row.outcome))
      : status !== 'IN_PROGRESS' || row.outcome !== 'RECOVERY_REQUIRED'))) throw new Error('Invalid shift Analyst outcome');
  return { repoKey: candidate.repoId, candidate, pinnedBaseRef: row.pinnedBaseRef, pipelineRunId: row.pipelineRunId, status,
    ...(analystFailure ? { analystFailure } : {}), ...(analystDeferReason ? { analystDeferReason } : {}),
    ...(failureReason ? { failureReason } : {}), ...(worktreeFailure ? { worktreeFailure } : {}),
    ...(typeof row.outcome === 'string' ? { outcome: row.outcome } : {}),
    ...(typeof row.pullNumber === 'number' ? { pullNumber: row.pullNumber } : {}),
    ...(tokenUsage ? { tokenUsage } : {}),
    ...(row.report === undefined ? {} : { report: reportSummary(row.report) }),
    ...(typeof checkpoint === 'string' ? { checkpointBinding: checkpoint } : {}) };
}

function event(value: unknown, id: string): ShiftTimelineEvent {
  const row = object(value);
  exact(row, ['timestamp', 'category', 'message', 'runId']);
  if (!canonicalTimestamp(row.timestamp) || row.runId !== id || typeof row.category !== 'string' ||
    !/^[A-Z_]{1,64}$/.test(row.category) || row.message !== row.category) throw new Error('Invalid shift event');
  return { timestamp: row.timestamp, runId: id, category: row.category, message: row.category };
}

function recovery(value: unknown, id: string): CrashRecovery {
  const row = object(value);
  exact(row, ['stoppedAt', 'resumedAt', 'resumedFromStep', 'runId']);
  if (!canonicalTimestamp(row.stoppedAt) || !canonicalTimestamp(row.resumedAt) || row.runId !== id ||
    typeof row.resumedFromStep !== 'string' || !/^[A-Z_]{1,64}$/.test(row.resumedFromStep)) throw new Error('Invalid shift recovery');
  return { stoppedAt: row.stoppedAt, resumedAt: row.resumedAt, resumedFromStep: row.resumedFromStep, runId: id };
}

function decode(value: unknown, id: string): ShiftRunState {
  const row = object(value);
  exact(row, ['version', 'configBinding', 'ignoreMemory', 'runId', 'status', 'ownerPid', 'recordedUptimeSec', 'processStartTime', 'startedAt', 'updatedAt', 'endedAt', 'mode', 'reposScanned', 'totalPasses',
    'wipCap', 'maxRetries', 'queue', 'crashRecoveries', 'timeline']);
  if (row.version !== 1 || typeof row.configBinding !== 'string' || !/^[a-f0-9]{64}$/.test(row.configBinding) ||
    typeof row.ignoreMemory !== 'boolean' || row.runId !== id || !states.some(status => status === row.status) || !modes.some(mode => mode === row.mode) ||
    !canonicalTimestamp(row.startedAt) || !canonicalTimestamp(row.updatedAt) || (row.endedAt !== undefined && !canonicalTimestamp(row.endedAt)) ||
    !integer(row.ownerPid, 1) || !validProcessIdentity(row) || !integer(row.reposScanned) || !integer(row.totalPasses, 1, 1) || !integer(row.wipCap, 1, WIP_CAP) ||
    !integer(row.maxRetries, 0, MAX_RETRIES) || !Array.isArray(row.queue) || !Array.isArray(row.crashRecoveries) || !Array.isArray(row.timeline)) {
    throw new Error('Invalid shift manifest');
  }
  const queue = row.queue.map((candidate: unknown, index) => item(candidate, id, index));
  if (row.status === 'COMPLETED' && queue.some(entry => entry.status === 'IN_PROGRESS' || (row.mode !== 'dry-run' && entry.status === 'PENDING'))) {
    throw new Error('Completed shift has unfinished work');
  }
  if (queue.filter(entry => entry.status === 'IN_PROGRESS').length > 1 ||
    new Set(queue.map(entry => entry.candidate.idempotencyKey)).size !== queue.length) throw new Error('Invalid shift queue');
  return { ...row, queue, crashRecoveries: row.crashRecoveries.map((entry: unknown) => recovery(entry, id)),
    timeline: row.timeline.map((entry: unknown) => event(entry, id)) } as unknown as ShiftRunState;
}

export async function shiftStateStore(root: string, id: string, outside: readonly string[], create = false) {
  assertShiftRunId(id);
  const directory = join(root, id);
  if (directory.split(/[/\\]/).includes('..')) throw new Error('Unsafe shift directory');
  for (const target of outside) {
    const rel = relative(target, directory);
    if (!rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) throw new Error('Shift state inside target');
  }
  const location = await stateDirectory(directory, create);
  const file = join(location, 'shift.json');
  return {
    async read() {
      await stateDirectory(location);
      if (!await stateFile(file)) return undefined;
      const text = await readFile(file, 'utf8');
      assertStateContainsNoCredentials(text);
      return decode(JSON.parse(text) as unknown, id);
    },
    async write(state: ShiftRunState) {
      await stateDirectory(location);
      const text = JSON.stringify(decode(state, id));
      assertStateContainsNoCredentials(text);
      await atomicStateWrite(file, text);
    },
    lock<T>(operation: () => Promise<T>) { return withWorkflowLease(join(location, 'shift.lease'), operation); },
  };
}
