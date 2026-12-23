import { randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { sharedAnalystFailure } from '../contracts/analyst-diagnostics.js';
import { WIP_CAP } from '../contracts/schemas.js';
import { parsePackageFilter } from '../engine/upgrade-identity.js';
import { cleanupStaleWorktrees } from '../engine/worktree-manager.js';
import { atomicStateWrite, stateDirectory, stateFile } from '../integrations/state-files.js';
import { createShiftLogger, pathInside, safeShiftError, trackShiftLogFailures } from '../runs/shift-logger.js';
import { continueWaitingShiftPass, resumeShiftRun, runShiftPass } from './shift-coordinator.js';
import type { ShiftOptions } from './shift-coordinator.js';
import { generateShiftReport, prepareReportOutput } from './shift-report.js';
import { readOvernightManifest } from './shift-report.js';
import { sha256 } from '../agents/analyst-safety.js';
import { shiftStateStore } from './shift-state.js';
import { quarantineReason } from './upgrade-outcome.js';

export function parseShiftDuration(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,4}[smh]$/.test(value)) throw new Error('Invalid shift duration');
  const unit = value.at(-1);
  const ms = Number(value.slice(0, -1)) * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : 1000);
  if (ms > 86_400_000) throw new Error('Shift duration exceeds 24 hours');
  return ms;
}

export interface OvernightOptions extends ShiftOptions {
  durationMs: number;
  intervalMs: number;
  marginMs?: number;
  monotonicNow?: () => number;
  logFile?: string;
  outputDir?: string;
  secrets?: readonly (string | undefined)[];
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type Stop = 'DEADLINE' | 'SHUTDOWN' | 'CIRCUIT_BREAKER' | 'RECOVERY_REQUIRED';

async function pause(ms: number, signal?: AbortSignal) {
  try { await delay(ms, undefined, { signal }); }
  catch (error) { if (!signal?.aborted || !(error instanceof Error) || error.name !== 'AbortError') throw error; }
}

export async function runOvernightShift(options: OvernightOptions, resumeId?: string) {
  const { durationMs, intervalMs, now = Date.now } = options;
  const marginMs = options.marginMs ?? 300_000;
  if (![durationMs, intervalMs].every(ms => Number.isSafeInteger(ms) && ms >= 1000 && ms <= 86_400_000)
    || !Number.isSafeInteger(marginMs) || marginMs < 0) throw new Error('Invalid overnight timing');
  if (options.dryRun) throw new Error('Overnight dry runs are not supported');
  parsePackageFilter(options.only);
  const started = now();
  const elapsedClock = options.monotonicNow ?? (() => performance.now());
  const monotonicStarted = elapsedClock();
  const worktreeRoot = resolve(options.cwd, '.worktrees/targets');
  const repos = await Promise.all(options.repos.map(async repo => ({ ...repo, localPath: await realpath(resolve(options.cwd, repo.localPath)) })));
  const outside = [...repos.map(repo => repo.localPath), worktreeRoot];
  const requestedRoot = options.runsRoot ?? join(options.cwd, 'runs');
  if (outside.some(root => pathInside(resolve(requestedRoot), root))) throw new Error('Shift state inside target');
  const runsRoot = await stateDirectory(requestedRoot, true);
  const logFile = options.logFile ?? join(runsRoot, 'night-shift.log');
  if (pathInside(resolve(logFile), resolve(options.cwd)) && !pathInside(resolve(logFile), runsRoot)) throw new Error('Log path must be in runs or outside the config checkout');
  const openingLog = createShiftLogger(logFile, outside, options.secrets ?? [], now);
  const logger = await (resumeId && options.logFile === undefined ? openingLog.catch(() => undefined) : openingLog);
  const runId = resumeId ?? randomUUID();
  const store = await shiftStateStore(runsRoot, runId, outside, !resumeId);
  const policy = { durationMs, intervalMs, marginMs, localOnly: options.localOnly ?? false, ignoreMemory: options.ignoreMemory ?? false,
    ...(options.only === undefined ? {} : { only: options.only }), ...(options.maxCandidates === undefined ? {} : { maxCandidates: options.maxCandidates }),
    ...(options.wipCap === undefined ? {} : { wipCap: options.wipCap }), ...(options.maxRetries === undefined ? {} : { maxRetries: options.maxRetries }) };
  const binding = sha256(JSON.stringify([repos, policy]));
  return store.lock(async () => {
    const file = join(runsRoot, runId, 'overnight.json');
    let prior: OvernightProgress | undefined;
    if (resumeId) {
      if (!await stateFile(file)) throw new Error('Overnight state does not exist');
      const saved = await readOvernightManifest(runId, file);
      const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<OvernightProgress>;
      if (raw.binding !== binding || !Number.isSafeInteger(raw.consecutive) || raw.consecutive! < 0 || raw.consecutive! > 3 ||
        (saved.stop !== null && saved.stop !== 'SHUTDOWN' && saved.stop !== 'RECOVERY_REQUIRED')) throw new Error('Overnight state cannot be resumed');
      prior = { ...saved, binding, consecutive: raw.consecutive! };
    }
    const originalStart = prior ? Date.parse(prior.startedAt) : started;
    const budget = Math.max(0, Math.min(durationMs, originalStart + durationMs - Math.max(started, prior ? Date.parse(prior.updatedAt) : started)));
    return executeOvernight(options, { runId, runsRoot, outside, worktreeRoot, repos, logger, started: originalStart,
      remaining: () => monotonicStarted + budget - elapsedClock() }, binding, policy, prior);
  });
}

type OvernightContext = { runId: string; runsRoot: string; outside: string[]; worktreeRoot: string; repos: ShiftOptions['repos'];
  logger: Awaited<ReturnType<typeof createShiftLogger>> | undefined; started: number; remaining: () => number };

type OvernightProgress = Awaited<ReturnType<typeof readOvernightManifest>> & { binding: string; consecutive: number };

type OvernightPolicy = Pick<OvernightOptions, 'durationMs' | 'intervalMs' | 'marginMs' | 'localOnly' | 'ignoreMemory' | 'only' | 'maxCandidates' | 'wipCap' | 'maxRetries'>;

export async function readOvernightPolicy(file: string): Promise<OvernightPolicy | undefined> {
  if (!await stateFile(file)) return undefined;
  const raw = JSON.parse(await readFile(file, 'utf8')) as { policy?: OvernightPolicy };
  if (!raw.policy) return undefined;
  const { durationMs, intervalMs, marginMs, localOnly, ignoreMemory, only, maxCandidates, wipCap, maxRetries } = raw.policy;
  if (typeof localOnly !== 'boolean' || typeof ignoreMemory !== 'boolean' || typeof durationMs !== 'number' ||
    typeof intervalMs !== 'number' || typeof marginMs !== 'number') throw new Error('Invalid overnight resume policy');
  return { durationMs, intervalMs, marginMs, localOnly, ignoreMemory, ...(only === undefined ? {} : { only }),
    ...(maxCandidates === undefined ? {} : { maxCandidates }), ...(wipCap === undefined ? {} : { wipCap }),
    ...(maxRetries === undefined ? {} : { maxRetries }) };
}

async function executeOvernight(options: OvernightOptions, context: OvernightContext, binding: string, policy: OvernightPolicy, prior?: OvernightProgress) {
  const { runId, runsRoot, outside, worktreeRoot, repos, logger, started, remaining } = context;
  const { durationMs, intervalMs, signal, now = Date.now, sleep = pause } = options;
  const marginMs = options.marginMs ?? 300_000;
  let recordedTime = started;
  const timestamp = () => {
    recordedTime = Math.max(recordedTime, now());
    return new Date(recordedTime).toISOString();
  };
  const logFailures = trackShiftLogFailures();
  const events = (pass: number) => logFailures.wrap(logger?.(runId, pass));
  const log = events(0);
  const directory = join(runsRoot, runId);
  await prepareReportOutput(options.outputDir ?? directory, outside, true);
  const manifest: OvernightProgress = prior ?? { version: 1, startedAt: new Date(started).toISOString(), updatedAt: timestamp(),
    passes: [], stop: null, binding, consecutive: 0 };
  const stoppedAt = manifest.updatedAt;
  manifest.stop = null;
  const persist = async () => {
    manifest.updatedAt = timestamp();
    await atomicStateWrite(join(directory, 'overnight.json'), JSON.stringify({ ...manifest, policy }));
  };
  await persist();
  if (prior) await log('OVERNIGHT_RESUMED', { sinceLastCheckpointMs: Math.max(0, now() - Date.parse(stoppedAt)) });
  else await log('SHIFT_STARTED', { mode: options.dryRun ? 'dry-run' : options.localOnly ? 'local-only' : 'publish',
    durationMs, intervalMs, wipCap: options.wipCap ?? WIP_CAP });
  for (const repo of repos) {
    if (signal?.aborted) break;
    try {
      const result = await cleanupStaleWorktrees(repo, worktreeRoot, false);
      await log('STARTUP_CLEANUP', { repo: repo.id, cleaned: result.removed.length, preserved: result.skipped.length + result.failed.length });
    } catch { await log('STARTUP_CLEANUP_FAILED', { repo: repo.id }); }
  }
  let consecutive = manifest.consecutive;
  let stop: Stop = 'DEADLINE';
  const excludeQuarantined = new Set(options.excludeQuarantined);
  const waiting = new Set<string>();
  const admitCandidate = () => !signal?.aborted && remaining() >= marginMs && remaining() > 0;
  const observe = (saved: Awaited<ReturnType<Awaited<ReturnType<typeof shiftStateStore>>['read']>>) => {
    for (const item of saved?.queue ?? []) {
      if ((item.status === 'FAILED' && quarantineReason(item.outcome)) ||
        (options.localOnly && item.status === 'COMPLETED' && ['CLEAN_UPGRADE', 'REPAIRED'].includes(item.outcome ?? ''))) {
        excludeQuarantined.add(item.candidate.idempotencyKey);
      }
    }
    if (saved?.queue.some(item => item.status === 'IN_PROGRESS' && item.outcome !== 'OPERATOR_SHUTDOWN')) return 'RECOVERY_REQUIRED' as const;
    if (saved?.status === 'FAILED' && saved.queue.some(item => sharedAnalystFailure(item.analystFailure))) return 'CIRCUIT_BREAKER' as const;
    return undefined;
  };
  for (const pass of prior?.passes ?? []) {
    const saved = await (await shiftStateStore(runsRoot, pass, outside)).read();
    if (!saved) continue; // The scheduler can stop before the first pass checkpoint.
    if (saved.status === 'RUNNING' && saved.queue.some(item => ['IN_PROGRESS', 'SKIPPED_WIP', 'PENDING'].includes(item.status))) {
      const { state } = await resumeShiftRun({ ...options, repos, runsRoot, runId: pass, admitCandidate, remainingShiftMs: remaining,
        event: events(manifest.passes.indexOf(pass) + 1) });
      const observed = observe(state);
      if (observed) { stop = observed; break; }
      if (state.queue.some(item => item.status === 'SKIPPED_WIP')) waiting.add(pass);
    } else {
      const observed = observe(saved);
      if (observed) { stop = observed; break; }
    }
  }
  if (consecutive >= 3 && stop === 'DEADLINE') stop = 'CIRCUIT_BREAKER';
  while (stop === 'DEADLINE' && !signal?.aborted && remaining() > 0) {
    const excluded = new Set(excludeQuarantined);
    for (const prior of waiting) {
      if (!admitCandidate()) break;
      const { state } = await continueWaitingShiftPass({ ...options, repos, runsRoot, admitCandidate, remainingShiftMs: remaining,
        event: events(manifest.passes.indexOf(prior) + 1) }, prior);
      const observed = observe(state);
      if (observed) { stop = observed; break; }
      const retained = state.queue.filter(item => item.status === 'SKIPPED_WIP');
      if (!retained.length) waiting.delete(prior);
      for (const item of state.queue) excluded.add(item.candidate.idempotencyKey);
    }
    if (stop !== 'DEADLINE') break;
    const passId = randomUUID();
    await shiftStateStore(runsRoot, passId, outside, true);
    manifest.passes.push(passId);
    await persist();
    const event = events(manifest.passes.length);
    await event('PASS_STARTED', { passId });
    const result = await runShiftPass({ ...options, repos, runsRoot, event, excludeQuarantined: excluded, admitCandidate, remainingShiftMs: remaining }, passId).catch(async (error: unknown) => {
      await event('PASS_FAILED', { fatal: true, ...safeShiftError(error, 'Shift pass failed') });
      return undefined;
    });
    const saved = result?.state ?? await (await shiftStateStore(runsRoot, passId, outside, true)).read();
    if (saved?.queue.some(item => item.status === 'SKIPPED_WIP')) waiting.add(passId);
    const observed = observe(saved);
    const noReposScanned = repos.length > 0 && saved?.reposScanned === 0;
    if (result && noReposScanned) {
      await event('PASS_FAILED', { fatal: true, errorClass: 'DiscoveryFailure', code: 'NO_REPOSITORIES_SCANNED', message: 'Discovery failed for every repository' });
    }
    const fatal = !result || noReposScanned || observed === 'CIRCUIT_BREAKER';
    consecutive = fatal ? consecutive + 1 : 0;
    manifest.consecutive = consecutive;
    await event('PASS_COMPLETED', { fatal, consecutiveErrors: consecutive });
    await persist();
    if (observed) { stop = observed; break; }
    if (consecutive >= 3) { stop = 'CIRCUIT_BREAKER'; break; }
    if (fatal) await event('CIRCUIT_BREAKER_PAUSE', { consecutiveErrors: consecutive });
    if (!signal?.aborted && remaining() > 0) await sleep(Math.min(intervalMs, remaining()), signal);
  }
  if (signal?.aborted && stop === 'DEADLINE') stop = 'SHUTDOWN';
  manifest.stop = stop;
  await persist();
  await log(stop);
  const artifacts = await generateShiftReport({ runsRoot, outside, runId, ...(options.outputDir ? { outputDir: options.outputDir } : {}) });
  await log('REPORT_WRITTEN', { markdown: artifacts.markdown.path, html: artifacts.html.path, json: artifacts.json.path });
  return { runId, reason: stop, artifacts, logFailures: logFailures.count() };
}
