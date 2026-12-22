import type { CandidateRecord, MorningReportInput, UpgradeReportEntry } from './report-types.js';

const commit = /^(?:[a-f\d]{40}|[a-f\d]{64})$/i;
const digest = /^[a-f\d]{64}$/i;
export const unavailable = 'Not recorded';
const stageLabels: Record<string, string> = {
  BASELINE_PASS: 'Passed', BASELINE_FAIL: 'Baseline failed', CLEAN_UPGRADE: 'Verified clean',
  BEHAVIORAL_REGRESSION: 'Regression', INSTALL_FAIL: 'Install failed', COMPILE_FAIL: 'Compile failed', RUNTIME_CRASH: 'Runtime failure',
};

export function behavior(entry: UpgradeReportEntry) {
  const { stageSummary: stage, behavioralEvidence: proof } = entry;
  const stages = ([['A · Original', stage.original, proof?.original],
    ['B · Raw upgrade', stage.rawUpgrade, proof?.raw],
    ['C · Repaired upgrade', stage.repairedUpgrade, proof?.repaired]] as const).map(([label, classification, observed]) => ({
    label, classification: classification ?? null, result: classification ? (stageLabels[classification] ?? classification) : unavailable,
    suite: observed?.suite ?? unavailable,
    probe: observed?.probe ?? unavailable, observation: observed?.observation ?? unavailable,
  }));
  const regression = stage.rawUpgrade === 'BEHAVIORAL_REGRESSION';
  const locked = digest.test(entry.probeDigest ?? '');
  const verifiedBaseline = stage.original === 'BASELINE_PASS' && locked && proof?.probeIntegrity === 'verified'
    && proof.original?.suite === 'passed' && proof.original.probe === 'passed';
  const silent = regression && verifiedBaseline && proof.raw?.suite === 'passed'
    && (proof.raw.probe === 'failed' || proof.raw.probe === 'passed') && proof.probeDetectedChange === true;
  const repaired = regression && verifiedBaseline && (silent || proof.raw?.suite === 'failed')
    && stage.repairedUpgrade === 'CLEAN_UPGRADE' && proof.repaired?.suite === 'passed' && proof.repaired.probe === 'passed'
    && entry.antiCheatPassed === true && entry.status !== 'CHEAT_ABORT';
  const clean = proof?.cleanInstall;
  const bound = clean && commit.test(clean.head) && commit.test(clean.tree) && clean.head === entry.headSha
    && clean.probeDigest === (entry.probeDigest ?? null) && (clean.probeDigest === null || locked);
  return { regression, silent, repaired, stages, affectedBehavior: proof?.affectedBehavior ?? unavailable,
    integrity: proof?.probeIntegrity === 'failed' ? 'Failed' : proof?.probeIntegrity === 'verified' && locked ? 'Verified'
      : locked ? 'Digest recorded; integrity check not recorded' : unavailable,
    cleanInstall: !clean ? unavailable : !bound ? 'Unverified for this head and probe' : clean.result === 'passed' ? 'Passed on verified head' : 'Failed on verified head',
    cleanInstallTree: bound ? clean.tree : null };
}

export function latestEntries(entries: readonly UpgradeReportEntry[]) {
  const byCandidate = new Map<string, UpgradeReportEntry>();
  for (const entry of entries) {
    const prior = byCandidate.get(entry.idempotencyKey);
    const time = Date.parse(entry.lastSeenAt) - Date.parse(prior?.lastSeenAt ?? '');
    // Prefer the non-promotion result on a timestamp tie; ambiguous recency must not turn green.
    if (!prior || time > 0 || (!(time < 0) && (prior.status === 'PROMOTED_READY' || entry.status !== 'PROMOTED_READY'))) {
      byCandidate.set(entry.idempotencyKey, entry);
    }
  }
  return [...byCandidate.values()];
}

export function queueMetrics(input: MorningReportInput) {
  if (!input.candidates) return { unique: input.candidatesDiscovered ?? null, attempted: input.upgradesAttempted ?? null,
    completed: input.upgradesCompleted ?? null, failed: null, capacity: input.skippedWip ?? null, pending: null, recordedAttempts: null };
  const rows = input.candidates;
  const latest = new Map<string, CandidateRecord>();
  const attempted = new Set<string>();
  const runs = new Set<string>();
  for (const row of rows) {
    const prior = latest.get(row.idempotencyKey);
    // A memory skip is not a new disposition and must not hide a prior failure or success.
    if (!prior || row.outcome !== 'SKIPPED_BY_MEMORY') latest.set(row.idempotencyKey, row);
    if (row.outcome !== 'SKIPPED_BY_MEMORY' && row.status !== 'PENDING' && row.status !== 'SKIPPED_WIP') {
      attempted.add(row.idempotencyKey);
      runs.add(row.runId);
    }
  }
  const current = [...latest.values()];
  return { unique: latest.size, attempted: attempted.size, recordedAttempts: runs.size,
    completed: current.filter(row => row.status === 'COMPLETED' && row.outcome !== 'SKIPPED_BY_MEMORY').length,
    failed: current.filter(row => row.status === 'FAILED').length,
    capacity: current.filter(row => row.status === 'SKIPPED_WIP').length,
    pending: current.filter(row => row.status === 'PENDING' || row.status === 'IN_PROGRESS').length };
}

export function distinctRecoveries(input: MorningReportInput) {
  return [...new Map(input.crashRecoveries.map(row => [JSON.stringify([row.runId, row.stoppedAt, row.resumedAt, row.resumedFromStep]), row])).values()];
}

export function uniqueCount(entries: readonly UpgradeReportEntry[]): number {
  return new Set(entries.map(entry => entry.idempotencyKey)).size;
}

export function retainedDraft(entry: UpgradeReportEntry): boolean {
  return entry.status === 'KEPT_DRAFT_SONAR_FAILED' || entry.status === 'KEPT_DRAFT_SONAR_TIMEOUT'
    || entry.status === 'KEPT_DRAFT_REVIEW_REJECTED' || entry.status === 'KEPT_DRAFT_HEAD_DRIFT';
}
