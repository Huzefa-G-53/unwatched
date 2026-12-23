import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { getOmegaCheckpointFile } from '../integrations/omega-runtime.js';
import { captureProcessIdentity, processLiveness } from '../engine/process-identity.js';
import { parsePackageFilter } from '../engine/upgrade-identity.js';
import { stateDirectory } from '../integrations/state-files.js';
import { withWorkflowLease } from './pr-lifecycle-journal.js';
import { sha256 } from '../agents/analyst-safety.js';
import { analystFailureReason, sharedAnalystFailure } from '../contracts/analyst-diagnostics.js';
import { MAX_RETRIES, WIP_CAP, parseTargetRepoConfig } from '../contracts/schemas.js';
import type { TargetRepoConfig } from '../contracts/schemas.js';
import { discoverShiftQueue } from './shift-discovery.js';
import { shiftStateStore } from './shift-state.js';
import type { ShiftQueueItem, ShiftRunState } from './shift-state.js';
import { readUpgradeRecoveryPhase, runUpgradePipeline, upgradePublishingTarget } from './upgrade-pipeline.js';
import { quarantineReason, toUpgradeReportEntry } from './upgrade-outcome.js';
import { recordedUpgradeEvidence } from './shift-evidence.js';
import type { UpgradePipelineInput, UpgradePipelineStatus } from './upgrade-pipeline.js';

import { candidateShiftEvent, safeShiftError, shiftEvents } from '../runs/shift-logger.js';
import type { ShiftEvent } from '../runs/shift-logger.js';
import { CANDIDATE_BUDGET_MS } from '../execution-budget.js';

export interface ShiftOptions {
  admitCandidate?: () => boolean;
  remainingShiftMs?: () => number;
  signal?: AbortSignal;
  event?: ShiftEvent;
  cwd: string;
  runsRoot?: string;
  repos: readonly TargetRepoConfig[];
  dryRun?: boolean;
  localOnly?: boolean;
  maxCandidates?: number;
  only?: string;
  excludeQuarantined?: ReadonlySet<string>;
  ignoreMemory?: boolean;
  wipCap?: number;
  maxRetries?: number;
  discover?: Parameters<typeof discoverShiftQueue>[2];
  now?: () => number;
  pipelineOptions?: (state: Readonly<ShiftRunState>, item: Readonly<ShiftQueueItem>) => Promise<PipelineDependencies>;
}

type PipelineDependencies = Omit<UpgradePipelineInput, 'repo' | 'candidate' | 'baseRef' | 'runId' | 'maxRetries' | 'wipCap' | 'publishPr' | 'ignoreMemory'>;
type Store = Awaited<ReturnType<typeof shiftStateStore>>;
type Setup = Awaited<ReturnType<typeof setup>>;
const failed = new Set<UpgradePipelineStatus>(['INSTALL_FAIL', 'REPAIR_FAILED', 'CHEAT_ABORT', 'BASELINE_FAIL', 'BASELINE_PREPARATION_FAILED']);

async function setup(options: ShiftOptions) {
  const wipCap = options.wipCap ?? WIP_CAP;
  const maxRetries = options.maxRetries ?? MAX_RETRIES;
  const only = parsePackageFilter(options.only);
  const max = options.maxCandidates ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(wipCap) || wipCap < 1 || wipCap > WIP_CAP || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRIES ||
    !Number.isSafeInteger(max) || max < 1 || (options.dryRun && options.localOnly)) throw new Error('Invalid shift options');
  const repos = await Promise.all(options.repos.map(async value => {
    const repo = parseTargetRepoConfig(value, 'shift repository');
    return { ...repo, localPath: await realpath(resolve(options.cwd, repo.localPath)) };
  }));
  if (new Set(repos.map(repo => repo.id)).size !== repos.length) throw new Error('Duplicate shift repository');
  const root = options.runsRoot ?? resolve(options.cwd, 'runs');
  const outside = [...repos.map(repo => repo.localPath), resolve(options.cwd, '.worktrees/targets')];
  return { repos, root, outside, wipCap, maxRetries, max, only, configBinding: sha256(JSON.stringify(repos)),
    timestamp: () => new Date((options.now ?? Date.now)()).toISOString() };
}

function mark(state: ShiftRunState, timestamp: string, category: string): void {
  state.updatedAt = timestamp;
  state.timeline.push({ timestamp, runId: state.runId, category, message: category });
}

async function pipelineInput(options: ShiftOptions, setup: Setup, state: ShiftRunState, item: ShiftQueueItem, event?: ShiftEvent): Promise<UpgradePipelineInput> {
  const repo = setup.repos.find(repo => repo.id === item.repoKey);
  if (!repo || !options.pipelineOptions) throw new Error('Shift pipeline dependencies unavailable');
  const dependencies = await options.pipelineOptions(state, item);
  const file = getOmegaCheckpointFile(dependencies.runtime);
  if (!file) throw new Error('Shift requires durable checkpoints');
  const binding = sha256(file);
  if ((item.status === 'IN_PROGRESS' || item.status === 'SKIPPED_WIP') && item.checkpointBinding !== binding) throw new Error('Shift checkpoint store does not match');
  item.checkpointBinding = binding;
  return { ...dependencies, afterPhase: async phase => {
    await dependencies.afterPhase?.(phase);
    await event?.(phase);
  }, repo, candidate: item.candidate, baseRef: item.pinnedBaseRef, runId: item.pipelineRunId,
    maxRetries: state.maxRetries, wipCap: state.wipCap, publishPr: state.mode === 'publish', ignoreMemory: state.ignoreMemory,
    ...(state.mode === 'publish' ? { managedRepositories: setup.repos.map(upgradePublishingTarget),
      shiftPullRequests: state.queue.flatMap(prior => {
        const target = setup.repos.find(entry => entry.id === prior.repoKey);
        return prior !== item && target && prior.pullNumber ? [{ target: upgradePublishingTarget(target), number: prior.pullNumber }] : [];
      }) } : {}) };
}

async function executeUpgrade(input: UpgradePipelineInput) {
  if (input.publishPr === false) return runUpgradePipeline(input);
  const file = getOmegaCheckpointFile(input.runtime);
  if (!file) throw new Error('Publishing requires durable checkpoints');
  const directory = await stateDirectory(dirname(file));
  return withWorkflowLease(join(directory, 'shift-publication.lease'), () => runUpgradePipeline(input));
}

async function executeQueue(options: ShiftOptions, setup: Setup, store: Store, state: ShiftRunState) {
  for (const item of state.queue) {
    if (item.status !== 'PENDING' && item.status !== 'IN_PROGRESS' && item.status !== 'SKIPPED_WIP') continue;
    const canStart = () => !options.signal?.aborted && (item.status === 'IN_PROGRESS' || !options.admitCandidate || options.admitCandidate());
    if (!canStart()) return saveCutoff(setup, store, state);
    const event = candidateShiftEvent(options.event, item.candidate);
    const input = await pipelineInput(options, setup, state, item, event);
    if (!canStart()) return saveCutoff(setup, store, state);
    if (options.signal) input.signal = options.signal;
    if (options.now && !input.candidateClock) input.candidateClock = options.now;
    const remaining = options.remainingShiftMs?.();
    if (remaining !== undefined) input.candidateBudgetMs = Math.max(1, Math.floor(Math.min(remaining, input.candidateBudgetMs ?? CANDIDATE_BUDGET_MS)));
    item.status = 'IN_PROGRESS';
    if (item.outcome === 'OPERATOR_SHUTDOWN') delete item.outcome;
    mark(state, setup.timestamp(), 'UPGRADE_STARTED');
    await store.write(state);
    await event?.('UPGRADE_STARTED', { pinned: item.pinnedBaseRef });
    const outcome = await shiftEvents.run(event, () => executeUpgrade(input));
    const reason = quarantineReason(outcome.status);
    item.outcome = outcome.status;
    if (outcome.status === 'RECOVERY_REQUIRED' && outcome.worktreeFailure) item.worktreeFailure = outcome.worktreeFailure;
    else delete item.worktreeFailure;
    if (reason) item.failureReason = reason;
    else delete item.failureReason;
    if (outcome.analystFailure) item.analystFailure = outcome.analystFailure;
    else delete item.analystFailure;
    if (outcome.analystDeferReason) item.analystDeferReason = outcome.analystDeferReason;
    else delete item.analystDeferReason;
    if (outcome.tokenUsage) item.tokenUsage = outcome.tokenUsage;
    if (outcome.status === 'SKIPPED_BY_MEMORY' || outcome.status === 'WIP_LIMIT') {
      mark(state, setup.timestamp(), outcome.status === 'WIP_LIMIT' ? 'SKIPPED_WIP' : outcome.status);
    }
    if (outcome.pr) item.pullNumber = outcome.pr.number;
    const entry = toUpgradeReportEntry(outcome);
    if (entry) item.report = { status: entry.status, repoName: entry.repoName, recordedAt: entry.lastSeenAt,
      ...(entry.tokenUsage ? { tokenUsage: entry.tokenUsage } : {}),
      ...(entry.durationMs === null ? {} : { durationMs: entry.durationMs }),
      attemptsUsed: entry.attemptsUsed, headSha: entry.headSha, ...(entry.prUrl ? { prUrl: entry.prUrl } : {}),
      ...(entry.reviewerSummary.decision ? { reviewDecision: entry.reviewerSummary.decision } : {}),
      ...(entry.reviewerSummary.confidence === undefined ? {} : { reviewConfidence: entry.reviewerSummary.confidence }),
      ...(entry.reviewerSummary.blockerCount === null ? {} : { blockerCount: entry.reviewerSummary.blockerCount }),
      evidence: recordedUpgradeEvidence(outcome, entry) };
    mark(state, setup.timestamp(), outcome.status);
    const interrupted = outcome.status === 'RECOVERY_REQUIRED' || outcome.status === 'OPERATOR_SHUTDOWN';
    if (!interrupted) item.status = outcome.status === 'WIP_LIMIT' ? 'SKIPPED_WIP' : (reason || failed.has(outcome.status)) ? 'FAILED' : 'COMPLETED';
    const sharedFailure = sharedAnalystFailure(item.analystFailure);
    if (sharedFailure) {
      state.status = 'FAILED';
      state.endedAt = setup.timestamp();
      mark(state, state.endedAt, 'SHARED_ANALYST_FAILURE');
    }
    await store.write(state);
    const explanation = item.analystFailure ? analystFailureReason(item.analystFailure) : item.analystDeferReason ?? reason;
    await event?.(outcome.status === 'WIP_LIMIT' ? 'SKIPPED_WIP' : outcome.status, {
      status: outcome.status, ...(explanation ? { reason: explanation } : {}), ...(item.worktreeFailure ? { worktreeFailure: item.worktreeFailure } : {}),
      ...(item.analystFailure ? { ...item.analystFailure } : {}),
      ...(outcome.pr ? { pr: outcome.pr.number } : {}),
      ...(outcome.review?.classification ? { verdict: outcome.review.classification } : {}),
      ...(outcome.tokenUsage ? outcome.tokenUsage : {}),
    });
    if (interrupted || sharedFailure || outcome.analystFailure?.stop === 'OPERATOR_SHUTDOWN') return { runId: state.runId, state };
  }
  if (state.queue.some(item => item.status === 'SKIPPED_WIP')) {
    mark(state, setup.timestamp(), 'SHIFT_WAITING_FOR_CAPACITY');
    await store.write(state);
    return { runId: state.runId, state };
  }
  return complete(setup, store, state);
}

async function saveCutoff(setup: Setup, store: Store, state: ShiftRunState) {
  mark(state, setup.timestamp(), 'CANDIDATE_CUTOFF');
  await store.write(state);
  return { runId: state.runId, state };
}

async function complete(setup: Setup, store: Store, state: ShiftRunState) {
  state.status = 'COMPLETED';
  state.endedAt = setup.timestamp();
  mark(state, state.endedAt, 'SHIFT_COMPLETED');
  await store.write(state);
  return { runId: state.runId, state };
}

export async function runShiftPass(options: ShiftOptions, runId = randomUUID()) {
  const env = await setup(options);
  const store = await shiftStateStore(env.root, runId, env.outside, true);
  return store.lock(async () => {
    const startedAt = env.timestamp();
    const discovery = await discoverShiftQueue(env.repos, options.cwd, options.discover, async (repo, error) => {
      await options.event?.('DISCOVERY_FAILED', { repo, ...safeShiftError(error, 'Repository discovery failed') });
    });
    const { only } = env;
    const selection = discovery.queue.filter(({ candidate }) => !options.excludeQuarantined?.has(candidate.idempotencyKey) &&
      (!only || (candidate.packageName === only.name && (only.version === undefined || candidate.targetVersion === only.version))));
    const queue: ShiftQueueItem[] = selection.slice(0, env.max).map((item, index) => ({ ...item, pipelineRunId: `${runId}-${index + 1}`, status: 'PENDING' }));
    const state: ShiftRunState = { version: 1, configBinding: env.configBinding, ignoreMemory: options.ignoreMemory ?? false,
      runId, status: 'RUNNING', ownerPid: process.pid, ...await captureProcessIdentity(), startedAt, updatedAt: startedAt, mode: options.dryRun ? 'dry-run' : options.localOnly ? 'local-only' : 'publish',
      reposScanned: discovery.reposScanned, totalPasses: 1, wipCap: env.wipCap, maxRetries: env.maxRetries, queue, crashRecoveries: [], timeline: [] };
    mark(state, env.timestamp(), discovery.failures ? 'DISCOVERY_PARTIAL' : 'DISCOVERY_COMPLETED');
    await store.write(state);
    await options.event?.('DISCOVERY', { candidates: queue.length, repos: discovery.reposScanned, failures: discovery.failures });
    return state.mode === 'dry-run' ? complete(env, store, state) : executeQueue(options, env, store, state);
  });
}

// Only the overnight scheduler continues a waiting pass owned by this process.
export async function continueWaitingShiftPass(options: ShiftOptions, runId: string) {
  const env = await setup(options);
  const store = await shiftStateStore(env.root, runId, env.outside);
  return store.lock(async () => {
    const state = await store.read();
    if (!state || state.configBinding !== env.configBinding || state.ownerPid !== process.pid ||
      state.queue.some(item => item.status === 'IN_PROGRESS') || !state.queue.some(item => item.status === 'SKIPPED_WIP')) {
      throw new Error('Shift pass is not eligible for capacity continuation');
    }
    return executeQueue(options, env, store, state);
  });
}

export async function resumeShiftRun(options: ShiftOptions & { runId: string }) {
  const env = await setup(options);
  const store = await shiftStateStore(env.root, options.runId, env.outside);
  return store.lock(async () => {
    const state = await store.read();
    if (!state || state.configBinding !== env.configBinding || (options.localOnly && state.mode !== 'local-only')) throw new Error('Shift configuration does not match');
    if (state.status !== 'RUNNING') return { runId: state.runId, state };
    if (await processLiveness(state.ownerPid, state) === 'alive') throw new Error('Shift owner is still alive');
    const item = state.queue.find(entry => entry.status === 'IN_PROGRESS');
    if (item) {
      const input = await pipelineInput(options, env, state, item);
      const phase = await readUpgradeRecoveryPhase(input);
      const resumedAt = env.timestamp();
      state.crashRecoveries.push({ stoppedAt: state.updatedAt, resumedAt, resumedFromStep: phase ?? 'NO_RECEIPT', runId: state.runId });
      mark(state, resumedAt, 'CRASH_RECOVERY');
      await options.event?.('CRASH_RECOVERY', { phase: phase ?? 'NO_RECEIPT' });
    }
    Object.assign(state, { ownerPid: process.pid, ...await captureProcessIdentity() });
    await store.write(state);
    return state.mode === 'dry-run' ? complete(env, store, state) : executeQueue(options, env, store, state);
  });
}
