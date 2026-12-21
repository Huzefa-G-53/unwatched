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
  RECOVERY_REQUIRED: 'Recovery required',
  LIFECYCLE_FAILED: 'Quarantined · pull request lifecycle failed',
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
  RECOVERY_REQUIRED: 'Preserve the checkout and reconcile the interrupted run before retrying.',
};

function gateMatches(entry: UpgradeReportEntry): boolean {
  const { headSha, sonarGate: gate } = entry;
  return headSha !== null && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(headSha)
    && gate.matchesExpectedHead && gate.analyzedHeadSha === headSha;
}

function hasVerifiedPromotion(entry: UpgradeReportEntry): boolean {
  return entry.status === 'PROMOTED_READY' && entry.sonarGate.status === 'OK'
    && gateMatches(entry) && safePrLink(entry.prUrl) !== undefined
    && entry.antiCheatPassed === true && entry.reviewerSummary.canPromoteToReady === true;
}

export function entryStatus(entry: UpgradeReportEntry): string {
  if (entry.status === 'PROMOTED_READY' && !hasVerifiedPromotion(entry)) return 'Promotion not verified';
  return statusLabels[entry.status];
}

export function gateLabel(entry: UpgradeReportEntry): string {
  const { analyzedHeadSha, status } = entry.sonarGate;
  if (status === 'UNRECORDED') return 'Not recorded';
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
    ...(stage.rawUpgrade === 'BEHAVIORAL_REGRESSION' && stage.repairedUpgrade === 'CLEAN_UPGRADE'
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
    `Probe SHA-256: ${probe}`,
    `Agent 3 verdict: ${reviewer.decision ?? 'not recorded'} (${promotion}, ${blockers}${confidence})${reviewer.summary ? ` — ${reviewer.summary}` : ''}`,
    `Anti-cheat: ${antiCheat}`,
    ...(entry.tokenUsage ? [`Tokens: ${entry.tokenUsage.totalTokens} total`] : []),
    `${entry.attemptsUsed} repair ${entry.attemptsUsed === 1 ? 'attempt' : 'attempts'} · ${duration(entry.durationMs)}`,
  ];
}

export function issueLines(entry: UpgradeReportEntry): string[] {
  const violations = entry.antiCheatViolations.map(v => {
    const location = v.lineNumber === undefined ? v.filePath : `${v.filePath}:${v.lineNumber}`;
    return `${v.code}${location ? ` (${location})` : ''}: ${v.message}`;
  });
  return [
    ...(entry.diagnosis ? [`Diagnosis: ${entry.diagnosis}`] : []),
    ...(entry.sonarGate.newIssuesCount === undefined ? [] : [`SonarQube new issues: ${entry.sonarGate.newIssuesCount}`]),
    ...(entry.sonarGate.failingConditions ?? []).map(condition => `SonarQube condition: ${condition}`),
    ...violations,
  ];
}

export function seenLine(entry: UpgradeReportEntry): string {
  return `Seen ${entry.seenCount} ${entry.seenCount === 1 ? 'time' : 'times'} · first ${displayTimestamp(entry.firstSeenAt)} · last ${displayTimestamp(entry.lastSeenAt)}`;
}

function duration(ms: number | null): string {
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
    `${displayTimestamp(shift.startedAt)} → ${displayTimestamp(shift.endedAt)} (UTC) · ${duration(shift.durationMs)}`,
    `${shift.reposScanned} ${shift.reposScanned === 1 ? 'repo' : 'repos'} scanned · ${shift.totalPasses} ${shift.totalPasses === 1 ? 'pass' : 'passes'} completed · ${shift.zeroChangePassesCount} zero-change ${shift.zeroChangePassesCount === 1 ? 'pass' : 'passes'}`,
    `Candidates discovered: ${recorded(shift.candidatesDiscovered)} · Attempted: ${recorded(shift.upgradesAttempted)} · Completed: ${recorded(shift.upgradesCompleted)}`,
    ...(shift.skippedByMemory === undefined && shift.skippedWip === undefined ? [] :
      [`Skipped by memory: ${shift.skippedByMemory ?? 0} · Skipped by WIP cap: ${shift.skippedWip ?? 0}`]),
    ...(shift.tokenUsage === undefined ? [] : [`Tokens: ${shift.tokenUsage ?
      `${shift.tokenUsage.promptTokens} prompt · ${shift.tokenUsage.completionTokens} completion · ${shift.tokenUsage.totalTokens} total` : 'not recorded'}`]),
    `Cost: ${shift.totalCostUsd === undefined ? 'not recorded' : `$${shift.totalCostUsd} USD`}`,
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

function uniqueFindings(entries: readonly UpgradeReportEntry[]): number {
  return new Set(entries.map(entry => entry.idempotencyKey)).size;
}

function countKpis(entries: readonly UpgradeReportEntry[], groups: ReturnType<typeof groupEntries>) {
  const repaired = entries.filter(entry => entry.status === 'REPAIRED' || (
    entry.stageSummary.rawUpgrade === 'BEHAVIORAL_REGRESSION' && entry.stageSummary.repairedUpgrade === 'CLEAN_UPGRADE'
    && entry.status !== 'CHEAT_ABORT' && entry.antiCheatPassed === true
  ));
  return [
    ['Ready PRs', new Set(groups.ready.map(entry => safePrLink(entry.prUrl))).size],
    ['Repaired Regressions', uniqueFindings(repaired)],
    ['Clean Upgrades', uniqueFindings(entries.filter(entry => entry.status === 'CLEAN_UPGRADE'
      || (entry.status === 'PROMOTED_READY' && entry.stageSummary.rawUpgrade === 'CLEAN_UPGRADE')))],
    ['Needs Human Attention', uniqueFindings(groups.attention)],
    ['Deferred', uniqueFindings(groups.deferred)],
    ['Cheat Aborts', uniqueFindings(entries.filter(entry => entry.status === 'CHEAT_ABORT'))],
  ] as const;
}

export function prepareReport(input: MorningReportInput) {
  const upgrades = deduplicateShiftFindings(input.upgrades);
  const timeline = orderTimeline([...input.timeline, ...recoveryEvents(input.crashRecoveries)]);
  const report = redactReportRecord({ ...input, upgrades, timeline });
  const groups = groupEntries(report.upgrades);
  const kpis = countKpis(report.upgrades, groups);
  const nextSteps = [...new Set(groups.attention.map(entry => actions[entry.status]).filter(step => step !== undefined))];
  return { report, groups, kpis, nextSteps };
}

export type PreparedReport = ReturnType<typeof prepareReport>;
