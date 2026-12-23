import { behavior, distinctRecoveries, latestEntries, queueMetrics, retainedDraft, unavailable, uniqueCount } from './report-evidence.js';
import { redactReportRecord, safePrLink } from './report-safety.js';
import { displayTimestamp, orderTimeline, recoveryEvents } from './report-timeline.js';
import { deduplicateShiftFindings, type MorningReportInput, type UpgradeReportEntry, type UpgradeReportStatus } from './report-types.js';

const statusLabels: Record<UpgradeReportStatus, string> = {
  PROMOTED_READY: 'Ready for review',
  KEPT_DRAFT_SONAR_FAILED: 'Draft · SonarQube gate failed',
  KEPT_DRAFT_SONAR_TIMEOUT: 'Draft · SonarQube gate timed out',
  KEPT_DRAFT_REVIEW_REJECTED: 'Draft · reviewer blocked promotion',
  CLEAN_UPGRADE: 'Clean upgrade',
  REPAIRED: 'Repaired regression',
  DEFERRED: 'Deferred',
  REPAIR_FAILED: 'Repair failed',
  INSTALL_FAIL: 'Install failed',
  CHEAT_ABORT: 'Aborted by anti-cheat',
  BASELINE_FAIL: 'Baseline verification failed',
  BASELINE_PREPARATION_FAILED: 'Baseline preparation failed',
  ANALYST_FAILED: 'Quarantined · Analyst failed before engineering',
  RECOVERY_REQUIRED: 'Recovery required',
  LIFECYCLE_FAILED: 'Quarantined · pull request lifecycle failed',
  DEFERRED_UNEXPLAINED_OUTPUT: 'Deferred · passing suite output changed without a confirmed regression',
  REPAIR_SETUP_ISOLATED: 'Quarantined · Tirion permission denied',
  REPAIR_QUARANTINED: 'Quarantined · worktree preserved after permission-denied edit',
  CANDIDATE_TIMEOUT: 'Candidate deadline expired',
  REVIEW_TIMEOUT: 'Independent review timed out',
  REMOTE_READ_FAILED: 'Remote verification unavailable',
  KEPT_DRAFT_REMOTE_READ_FAILED: 'Draft · remote verification unavailable',
  PROMOTION_STATE_UNCERTAIN: 'Quarantined · promotion not confirmed',
  INVALID_HANDOFF: 'Quarantined · invalid handoff',
  KEPT_DRAFT_HEAD_DRIFT: 'Quarantined · draft head changed',
};

const actions: Partial<Record<UpgradeReportStatus, string>> = {
  PROMOTED_READY: 'Reconcile the PR, SonarQube analysis, and review evidence before merging.',
  KEPT_DRAFT_SONAR_FAILED: 'Fix the failing gate conditions and wait for analysis of the new head.',
  KEPT_DRAFT_SONAR_TIMEOUT: 'Check whether SonarQube analyzed this PR head; leave it in Draft until the gate is verified.',
  KEPT_DRAFT_REVIEW_REJECTED: 'Address the independent review blockers before requesting another review.',
  REPAIR_FAILED: 'Review the recorded failure and reproduce it with the locked probe before retrying.',
  INSTALL_FAIL: 'Check the install diagnostics and confirm the target version resolves against the lockfile.',
  CHEAT_ABORT: 'Restore the protected checks and rerun against the original locked probe.',
  BASELINE_FAIL: 'Verify the original checkout and its tests before attempting the upgrade.',
  BASELINE_PREPARATION_FAILED: 'Check the pinned checkout and baseline preparation records before retrying.',
  ANALYST_FAILED: 'Check the recorded Analyst failure before admitting this upgrade to a new shift.',
  RECOVERY_REQUIRED: 'Preserve the checkout and reconcile the interrupted run before retrying.',
};

function gateMatches(entry: UpgradeReportEntry): boolean {
  const { headSha, sonarGate: gate } = entry;
  return headSha !== null && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(headSha)
    && gate.matchesExpectedHead && gate.analyzedHeadSha === headSha;
}

function hasVerifiedPromotion(entry: UpgradeReportEntry): boolean {
  if (entry.reviewerSummary.blockerCount !== null && entry.reviewerSummary.blockerCount !== 0) return false;
  const proof = entry.behavioralEvidence;
  const final = entry.stageSummary.repairedUpgrade ? proof?.repaired : proof?.raw;
  if (proof?.probeIntegrity === 'failed' || proof?.cleanInstall?.result === 'failed' || final?.suite === 'failed' || final?.probe === 'failed'
    || entry.stageSummary.original === 'BASELINE_FAIL' || (entry.stageSummary.repairedUpgrade && entry.stageSummary.repairedUpgrade !== 'CLEAN_UPGRADE')
    || (!entry.stageSummary.repairedUpgrade && entry.stageSummary.rawUpgrade && entry.stageSummary.rawUpgrade !== 'CLEAN_UPGRADE')) return false;
  return entry.status === 'PROMOTED_READY' && entry.sonarGate.status === 'OK'
    && behavior(entry).cleanInstall === 'Passed on verified head' && final?.suite === 'passed'
    && (!entry.probeDigest || (final.probe === 'passed' && proof?.probeIntegrity === 'verified'))
    && entry.reviewerSummary.decision === 'NOISE_FALSE_POSITIVE'
    && gateMatches(entry) && safePrLink(entry.prUrl) !== undefined
    && entry.antiCheatPassed === true && entry.reviewerSummary.canPromoteToReady === true;
}

export function entryStatus(entry: UpgradeReportEntry): string {
  if (entry.status === 'PROMOTED_READY' && !hasVerifiedPromotion(entry)) return 'Promotion not verified';
  return statusLabels[entry.status];
}

export function gateLabel(entry: UpgradeReportEntry): string {
  const { analyzedHeadSha, status } = entry.sonarGate;
  if (status === 'UNRECORDED') return unavailable;
  if (status === 'NONE' && !analyzedHeadSha) return 'No analysis recorded';
  if (!analyzedHeadSha) return `${status} · analyzed commit not recorded`;
  return `${status} · ${gateMatches(entry) ? 'matches PR head' : 'not verified for PR head'}`;
}

export function entryTitle(entry: UpgradeReportEntry): string {
  return `${entry.repoName} / ${entry.packageName}: ${entry.currentVersion} → ${entry.targetVersion}`;
}

export function stageLines(entry: UpgradeReportEntry): string[] {
  const stage = entry.stageSummary;
  return [
    `A (ORIGINAL): ${stage.original ?? 'not recorded'}`,
    `B (RAW_UPGRADE): ${stage.rawUpgrade ?? 'not recorded'}`,
    `C (REPAIRED_UPGRADE): ${stage.repairedUpgrade ?? 'not recorded'}`,
    ...(behavior(entry).repaired
      ? ['Stage progression: regression caught in Stage B and repaired in Stage C'] : []),
    `Behavioral diff: ${stage.normalizedDiffSummary ?? 'not recorded'}`,
  ];
}

export function proofLines(entry: UpgradeReportEntry): string[] {
  const reviewer = entry.reviewerSummary;
  const confidence = reviewer.confidence === undefined ? '' : `, ${Math.round(reviewer.confidence * 100)}% confidence`;
  const blockers = reviewer.blockerCount === null ? 'blocker count not recorded' : `${reviewer.blockerCount} blockers`;
  const promotion = reviewer.canPromoteToReady === null ? 'promotion recommendation not recorded'
    : reviewer.canPromoteToReady ? 'recommends promotion' : 'does not recommend promotion';
  const antiCheat = entry.antiCheatPassed === null ? 'not recorded' : entry.antiCheatPassed ? 'passed' : 'failed';
  const probe = entry.probeDigest ? `${entry.probeDigest.slice(0, 12)}…` : 'not recorded';
  return [
    `Probe SHA-256: ${probe}${entry.probeDigest ? ` (${entry.probeDigest})` : ''}`,
    `IndependentReviewer verdict: ${reviewer.decision ?? 'not recorded'} (${promotion}, ${blockers}${confidence})${reviewer.summary ? ` — ${reviewer.summary}` : ''}`,
    `Anti-cheat: ${antiCheat}`,
    ...(entry.recoveredAttempts?.length ? [`Confirmed guarded recovery of repair attempt(s): ${entry.recoveredAttempts.join(', ')}`] : []),
    `Omega tokens: ${entry.tokenUsage ? `${entry.tokenUsage.totalTokens} total` : 'not recorded'}`,
    `${entry.attemptsUsed} repair ${entry.attemptsUsed === 1 ? 'attempt' : 'attempts'} · ${duration(entry.durationMs)}`,
  ];
}

export function issueLines(entry: UpgradeReportEntry): string[] {
  const violations = entry.antiCheatViolations.map(v => {
    const location = v.lineNumber === undefined ? v.filePath : `${v.filePath}:${v.lineNumber}`;
    return `${v.code}${location ? ` (${location})` : ''}: ${v.message}`;
  });
  return [
    ...(entry.analystReason ? [`Analyst: ${entry.analystReason}`] : []),
    ...(entry.engineeringDiagnostics?.raw?.probeSkipReason === 'no-grounded-behavior'
      ? ['Analyst probe skipped: no grounded application behavior was identified for this probe.'] : []),
    ...(entry.diagnosis ? [`Diagnosis: ${entry.diagnosis}`] : []),
    ...(entry.sonarGate.newIssuesCount === undefined ? [] : [`SonarQube new issues: ${entry.sonarGate.newIssuesCount}`]),
    ...(entry.sonarGate.failingConditions ?? []).map(condition => `SonarQube condition: ${condition}`),
    ...violations,
  ];
}

export function seenLine(entry: UpgradeReportEntry): string {
  return `Seen ${entry.seenCount} ${entry.seenCount === 1 ? 'time' : 'times'} · first ${displayTimestamp(entry.firstSeenAt)} · last ${displayTimestamp(entry.lastSeenAt)}`;
}

export function duration(ms: number | null): string {
  if (ms === null) return 'duration not recorded';
  const seconds = Math.floor(ms / 1_000);
  if (!seconds) return `${ms} ms`;
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return `${hours ? `${hours}h ` : ''}${hours || minutes ? `${minutes}m ` : ''}${seconds % 60}s`;
}

export function shiftLines(shift: MorningReportInput): string[] {
  const recorded = (value?: number) => value ?? 'not recorded';
  return [
    `Started ${displayTimestamp(shift.startedAt)} · ${shift.lastRecordedAt ? `last checkpoint ${displayTimestamp(shift.lastRecordedAt)}` : `finished ${displayTimestamp(shift.endedAt)}`} (UTC)`,
    `${shift.lastRecordedAt ? 'Recorded wall-clock span' : 'Wall-clock duration'}: ${duration(shift.durationMs)} · Configured duration: ${duration(shift.configuredDurationMs ?? null)}`,
    ...(shift.stopReason ? [`Stop reason: ${shift.stopReason}`] : []),
    ...(shift.missingPasses ? [`Pass records unavailable: ${shift.missingPasses}`] : []),
    `${shift.reposScanned} ${shift.reposScanned === 1 ? 'repo' : 'repos'} scanned${shift.totalPasses > 1 ? ' (largest recorded pass; unique total unavailable)' : ''} · ${shift.totalPasses} ${shift.totalPasses === 1 ? 'pass' : 'passes'} recorded · ${shift.zeroChangePassesCount} zero-change ${shift.zeroChangePassesCount === 1 ? 'pass' : 'passes'}`,
    `Candidates discovered: ${recorded(shift.candidatesDiscovered)} · Attempted: ${recorded(shift.upgradesAttempted)} · Completed: ${recorded(shift.upgradesCompleted)}`,
    ...(shift.skippedByMemory === undefined && shift.skippedWip === undefined ? [] :
      [`Skipped by memory: ${shift.skippedByMemory ?? 0} · Skipped by WIP cap: ${shift.skippedWip ?? 0}`]),

  ];
}

function groupEntries(entries: readonly UpgradeReportEntry[]) {
  const ready: UpgradeReportEntry[] = [];
  const local: UpgradeReportEntry[] = [];
  const attention: UpgradeReportEntry[] = [];
  const deferred: UpgradeReportEntry[] = [];
  for (const entry of entries) {
    if (hasVerifiedPromotion(entry)) ready.push(entry);
    else if (entry.status === 'CLEAN_UPGRADE' || entry.status === 'REPAIRED') local.push(entry);
    else if (entry.status === 'DEFERRED') deferred.push(entry);
    else attention.push(entry);
  }
  return { ready, local, attention, deferred };
}

export function nextAction(entry: UpgradeReportEntry): string {
  if (entry.status === 'PROMOTED_READY' && !hasVerifiedPromotion(entry)) return 'Verify the exact PR head, SonarQube gate, integrity checks, and independent review before treating this PR as ready.';
  if (entry.diagnosis === 'UNSUPPORTED_RUNNER') return 'Configure a supported test runner and verify the baseline before retrying.';
  switch (entry.status) {
    case 'DEFERRED': return 'Review the recorded deferral and retry only when its prerequisite is met.';
    case 'DEFERRED_UNEXPLAINED_OUTPUT': return 'Reproduce the suite output change or add a locked probe before retrying.';
    case 'REPAIR_SETUP_ISOLATED': return 'Review the headless Tirion permission policy before starting a new run.';
    case 'REPAIR_QUARANTINED': return 'Inspect the preserved candidate worktree and Tirion permission policy before retrying.';
    case 'LIFECYCLE_FAILED': return 'Check the lifecycle checkpoint and provider health before resuming; the underlying cause is not established.';
    case 'PROMOTION_STATE_UNCERTAIN': return 'Confirm the current PR state and exact head before any retry.';
    case 'INVALID_HANDOFF': return 'Inspect the pinned baseline and verification handoff; do not reuse unverified evidence.';
    case 'KEPT_DRAFT_HEAD_DRIFT': return 'Reconcile the draft head and rerun verification for that exact revision.';
    default: return actions[entry.status] ?? 'Inspect the recorded verification before deciding whether to retry.';
  }
}

export function prepareReport(input: MorningReportInput) {
  const clean = redactReportRecord(input);
  const upgrades = deduplicateShiftFindings(clean.upgrades);
  const crashRecoveries = distinctRecoveries(clean);
  const events = [...clean.timeline, ...recoveryEvents(crashRecoveries)];
  const timeline = orderTimeline([...new Map(events.map(event => [JSON.stringify([event.timestamp, event.category, event.runId, event.message]), event])).values()]);
  const current = latestEntries(upgrades);
  const groups = groupEntries(current);
  const repaired = uniqueCount(upgrades.filter(entry => behavior(entry).repaired));
  const queue = queueMetrics(clean);
  const recordedIds = new Set(current.map(entry => entry.idempotencyKey));
  const queueOnly = [...new Map((clean.candidates ?? []).filter(row => row.outcome !== 'SKIPPED_BY_MEMORY')
    .map(row => [row.idempotencyKey, row])).values()].filter(row => !recordedIds.has(row.idempotencyKey));
  const behaviorRows = latestEntries(upgrades.filter(entry => behavior(entry).regression));
  const retain = new Set(current.filter(retainedDraft).map(entry => safePrLink(entry.prUrl) ?? entry.idempotencyKey)).size;
  const ready = new Set(groups.ready.map(entry => safePrLink(entry.prUrl))).size;
  const needsAttention = groups.attention.length + groups.deferred.length + queueOnly.length;
  const metrics = { ...queue, ready, retainedDrafts: retain, deferred: groups.deferred.length,
    behavioralRegressions: behaviorRows.length, silentRegressions: behaviorRows.filter(entry => behavior(entry).silent).length,
    repaired, localSuccesses: groups.local.length, recoveryEvents: crashRecoveries.length, needsAttention };
  const runStatus = clean.runStatus ?? 'UNVERIFIED';
  const activity = activityLines(clean, clean.upgrades);
  const briefing = briefingText(runStatus, metrics, clean.missingPasses ?? 0);
  const findings = upgrades.map((entry, index) => {
    const { prUrl, ...details } = entry;
    const link = safePrLink(prUrl);
    return { ...details, ...(link ? { prUrl: link } : {}), anchor: `upgrade-${index + 1}`,
      disposition: entryStatus(entry), current: current.includes(entry), readyForReview: current.includes(entry) && hasVerifiedPromotion(entry),
      evidence: behavior(entry), sonarVerification: gateLabel(entry), nextAction: nextAction(entry) };
  });
  const report = { ...clean, ...(queue.unique === null ? {} : { candidatesDiscovered: queue.unique }),
    ...(queue.attempted === null ? {} : { upgradesAttempted: queue.attempted }),
    ...(queue.completed === null ? {} : { upgradesCompleted: queue.completed }),
    ...(queue.capacity === null ? {} : { skippedWip: queue.capacity }),
    runStatus, upgrades: findings, timeline, crashRecoveries, briefing, metrics, activity, queueOnly };
  const anchors = new Map(upgrades.map((entry, index) => [entry, findings[index]?.anchor ?? '']));
  return { report, groups, behaviorRows, queueOnly, anchors };
}

export function countedAttempts(count: number): string {
  return `${count} repair ${count === 1 ? 'attempt' : 'attempts'}`;
}

function activityLines(input: MorningReportInput, upgrades: readonly UpgradeReportEntry[]): string[] {
  const runs = new Map<string, UpgradeReportEntry>();
  for (const entry of upgrades) if (entry.pipelineRunId) runs.set(entry.pipelineRunId, entry);
  const usage = input.tokenUsage;
  return [
    ...(runs.size ? [countedAttempts([...runs.values()].reduce((sum, entry) => sum + entry.attemptsUsed, 0)) + ' across identified pipeline runs.'] : []),
    ...([...runs.values()].some(entry => entry.reviewerInvoked !== undefined) ? [
      `IndependentReviewer ran on ${[...runs.values()].filter(entry => entry.reviewerInvoked).length} recorded final reviews.`] : []),
    `Omega: ${usage ? `${usage.promptTokens} prompt · ${usage.completionTokens} completion · ${usage.totalTokens} total tokens reported` : 'token usage not recorded'}.`,
    'Per-agent timings, call counts and Tirion token usage are not recorded.',
    `Cost: ${input.totalCostUsd === undefined ? 'not recorded' : `$${input.totalCostUsd} USD`}`,
  ];
}

function briefingText(status: string, metrics: ReturnType<typeof queueMetrics> & { ready: number; behavioralRegressions: number; repaired: number; needsAttention: number; recoveryEvents: number }, missing: number) {
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  const lead = metrics.unique === 0 && !missing && status === 'COMPLETED' ? 'No eligible upgrades were recorded.'
    : metrics.unique === null ? 'Candidate totals are unavailable.'
      : `Guardian recorded ${count(metrics.unique, 'unique candidate')}${metrics.attempted === null ? '' : ` and attempted ${metrics.attempted}`}.`;
  return `${lead} ${count(metrics.ready, 'PR')} ${metrics.ready === 1 ? 'is' : 'are'} ready for review. `
    + `${count(metrics.behavioralRegressions, 'behavioral regression')} recorded; ${metrics.repaired} verified as repaired. `
    + `${count(metrics.needsAttention, 'candidate')} ${metrics.needsAttention === 1 ? 'needs' : 'need'} attention.`
    + (metrics.recoveryEvents ? ` ${count(metrics.recoveryEvents, 'recovery')} recorded.` : '')
    + (status !== 'COMPLETED' || missing ? ' Run evidence may be incomplete.' : '');
}

export type PreparedReport = ReturnType<typeof prepareReport>;

export function metricRows(m: PreparedReport['report']['metrics']) {
  return [['Unique candidates', m.unique], ['Candidates attempted', m.attempted], ['Ready PRs', m.ready],
    ['Behavioral regressions', m.behavioralRegressions], ['Needs attention', m.needsAttention],
    ['Pipeline runs attempted', m.recordedAttempts], ['Retained drafts', m.retainedDrafts], ['Deferred', m.deferred], ['Failed upgrades', m.failed],
    ['Capacity-limited', m.capacity], ['Pending or in progress', m.pending],
    ['Silent regressions', m.silentRegressions], ['Repairs verified', m.repaired], ['Recovery events', m.recoveryEvents],
    ['Local successes', m.localSuccesses]] as const;
}

export function queueAction(row: NonNullable<MorningReportInput['candidates']>[number]): string {
  if (row.status === 'SKIPPED_WIP') return 'Free PR capacity and retry this candidate.';
  if (row.status === 'PENDING') return 'Resume the pending candidate when the shift can continue.';
  if (row.status === 'IN_PROGRESS' || row.outcome === 'RECOVERY_REQUIRED') return 'Reconcile the checkpoint and confirm no writer remains before resuming.';
  if (row.outcome === 'UNSUPPORTED_RUNNER') return 'Configure a supported runner and verify the baseline before retrying.';
  if (row.outcome === 'AUTH_FAILED') return 'Check the integration credentials and scoped access without printing secret values.';
  return 'Inspect the recorded checkpoint. The detailed result and root cause are unavailable in this report.';
}

export function sonarHistory(entry: UpgradeReportEntry): string[] {
  const prior = entry.sonarComparison;
  return prior ? [`Original analysis: ${prior.originalHead}`, `Repair attempt: ${prior.attempt}`, ...prior.conditions,
    ...prior.issues.map(issue => `${issue.rule} / ${issue.key}: ${issue.disposition === 'not-listed'
      ? 'Not listed in available results; resolution unverified' : issue.disposition}`)] : ['Prior analysis and issue resolution not recorded.'];
}

export function recoveryLines(report: PreparedReport['report']): string[] {
  return report.crashRecoveries.map(row => {
    const gap = Date.parse(row.resumedAt) - Date.parse(row.stoppedAt);
    return `${row.runId}: ${row.stoppedAt} → ${row.resumedAt} · checkpoint ${row.resumedFromStep} · gap ${duration(Number.isFinite(gap) && gap >= 0 ? gap : null)}`;
  });
}
