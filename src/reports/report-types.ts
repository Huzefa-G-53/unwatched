import type { MigrationPlan, ReviewVerdict, SONAR_GATE_STATUSES, StageExperimentResult, UpgradeCandidate } from '../contracts/schemas.js';
import type { AnalystFailureEvidence } from '../contracts/analyst-diagnostics.js';
import type { AntiCheatReport } from '../engine/anti-cheat.js';

import type { TokenUsage } from '../integrations/omega-runtime.js';

export type UpgradeReportStatus = 'PROMOTED_READY' | 'KEPT_DRAFT_SONAR_FAILED' | 'KEPT_DRAFT_SONAR_TIMEOUT'
  | 'KEPT_DRAFT_REVIEW_REJECTED' | 'CLEAN_UPGRADE' | 'REPAIRED' | 'DEFERRED' | 'REPAIR_FAILED'
  | 'INSTALL_FAIL' | 'CHEAT_ABORT' | 'BASELINE_FAIL' | 'BASELINE_PREPARATION_FAILED' | 'ANALYST_FAILED' | 'RECOVERY_REQUIRED'
  | 'LIFECYCLE_FAILED' | 'PROMOTION_STATE_UNCERTAIN' | 'INVALID_HANDOFF' | 'KEPT_DRAFT_HEAD_DRIFT'
  | 'DEFERRED_UNEXPLAINED_OUTPUT' | 'REPAIR_SETUP_ISOLATED' | 'REPAIR_QUARANTINED' | 'CANDIDATE_TIMEOUT' | 'REVIEW_TIMEOUT' | 'REMOTE_READ_FAILED' | 'KEPT_DRAFT_REMOTE_READ_FAILED';

export interface StageObservation {
  suite: 'passed' | 'failed' | 'not-run';
  probe: 'passed' | 'failed' | 'not-run';
  observation?: string;
}

/** Optional, bounded reporting projection; legacy classifications do not imply a probe result. */
export interface BehavioralEvidence {
  affectedBehavior?: string;
  original?: StageObservation;
  raw?: StageObservation;
  repaired?: StageObservation;
  probeDetectedChange?: boolean;
  probeIntegrity?: 'verified' | 'failed' | 'unverified';
  cleanInstall?: { head: string; tree: string; probeDigest: string | null; result: 'passed' | 'failed' };
}

export interface SonarComparison {
  originalHead: string;
  conditions: readonly string[];
  attempt: number;
  issues: readonly { rule: string; key: string; disposition: 'resolved' | 'not-listed' | 'remaining' | 'unverified' }[];
}

export interface CandidateRecord extends Pick<UpgradeCandidate, 'idempotencyKey' | 'packageName' | 'currentVersion' | 'targetVersion'> {
  repoName: string;
  runId: string;
  status: 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'FAILED' | 'SKIPPED_WIP';
  outcome?: string;
  reason?: string;
  analystFailure?: AnalystFailureEvidence;
  tokenUsage?: TokenUsage | null;
}

export interface StageSummary {
  original?: StageExperimentResult['classification'];
  rawUpgrade?: StageExperimentResult['classification'];
  repairedUpgrade?: StageExperimentResult['classification'];
  normalizedDiffSummary?: StageExperimentResult['normalizedDiffSummary'];
}

export interface UpgradeReportEntry extends Pick<UpgradeCandidate, 'idempotencyKey' | 'packageName' | 'currentVersion' | 'targetVersion'> {
  repoName: string;
  status: UpgradeReportStatus;
  headSha: string | null;
  prUrl?: string;
  prNumber?: number;
  attemptsUsed: number;
  durationMs: number | null;
  tokenUsage?: TokenUsage | null;
  probeDigest?: string;
  stageSummary: StageSummary;
  pipelineRunId?: string;
  behavioralEvidence?: BehavioralEvidence;
  analystReason?: string;
  engineeringDiagnostics?: import('../engine/verification-diagnostics.js').EngineeringDiagnostics;
  reviewerInvoked?: boolean;
  recoveredAttempts?: readonly number[];
  sonarComparison?: SonarComparison;
  antiCheatPassed: AntiCheatReport['passed'] | null;
  antiCheatViolations: Readonly<AntiCheatReport['violations']>;
  sonarGate: {
    status: (typeof SONAR_GATE_STATUSES)[number] | 'UNRECORDED';
    analyzedHeadSha: string | null;
    matchesExpectedHead: boolean;
    failingConditions?: readonly string[];
    newIssuesCount?: number;
  };
  reviewerSummary: {
    decision: ReviewVerdict['classification'] | null;
    canPromoteToReady: boolean | null;
    confidence?: ReviewVerdict['confidence'];
    blockerCount: number | null;
    summary: string;
  };
  diagnosis?: NonNullable<MigrationPlan['deferReason']>;
  seenCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface ShiftTimelineEvent {
  timestamp: string;
  category: string;
  message: string;
  runId?: string;
}

export interface CrashRecovery {
  stoppedAt: string;
  resumedAt: string;
  resumedFromStep: string;
  runId: string;
}

export interface MorningReportInput {
  shiftId: string;
  startedAt: string;
  endedAt: string;
  durationMs: number | null;
  tokenUsage?: TokenUsage | null;
  reposScanned: number;
  totalPasses: number;
  crashRecoveries: readonly CrashRecovery[];
  zeroChangePassesCount: number;
  candidatesDiscovered?: number;
  upgradesAttempted?: number;
  upgradesCompleted?: number;
  skippedByMemory?: number;
  skippedWip?: number;
  totalCostUsd?: number;
  candidates?: readonly CandidateRecord[];
  configuredDurationMs?: number;
  runStatus?: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'INTERRUPTED' | 'RECOVERY_REQUIRED' | 'UNVERIFIED';
  stopReason?: string;
  lastRecordedAt?: string;
  missingPasses?: number;
  synthetic?: boolean;
  offlineTestEvidence?: boolean;
  upgrades: readonly UpgradeReportEntry[];
  timeline: readonly ShiftTimelineEvent[];
}

function evidenceKey(entry: UpgradeReportEntry): string {
  const { stageSummary: stage, sonarGate: gate, reviewerSummary: reviewer } = entry;
  return JSON.stringify([
    entry.idempotencyKey, entry.repoName, entry.packageName, entry.currentVersion, entry.targetVersion,
    entry.status, entry.headSha, entry.prUrl, entry.prNumber, entry.probeDigest,
    stage.original, stage.rawUpgrade, stage.repairedUpgrade, stage.normalizedDiffSummary,
    entry.antiCheatPassed, entry.antiCheatViolations.map(v => [v.code, v.filePath, v.lineNumber, v.snippet, v.message]),
    gate.status, gate.analyzedHeadSha, gate.matchesExpectedHead, gate.failingConditions ?? [], gate.newIssuesCount,
    reviewer.decision, reviewer.canPromoteToReady, reviewer.confidence, reviewer.blockerCount, reviewer.summary,
    entry.diagnosis, entry.behavioralEvidence, entry.sonarComparison, entry.engineeringDiagnostics,
  ]);
}

export function deduplicateShiftFindings(entries: readonly UpgradeReportEntry[]): UpgradeReportEntry[] {
  const findings = new Map<string, UpgradeReportEntry>();
  for (const entry of entries) {
    const key = evidenceKey(entry);
    const prior = findings.get(key);
    if (!prior) {
      findings.set(key, { ...entry });
      continue;
    }
    const earlier = Date.parse(entry.firstSeenAt) < Date.parse(prior.firstSeenAt);
    const later = Date.parse(entry.lastSeenAt) > Date.parse(prior.lastSeenAt);
    findings.set(key, {
      ...(later ? entry : prior),
      firstSeenAt: earlier ? entry.firstSeenAt : prior.firstSeenAt,
      lastSeenAt: later ? entry.lastSeenAt : prior.lastSeenAt,
      seenCount: prior.seenCount + entry.seenCount,
    });
  }
  return [...findings.values()];
}

export { readShiftJournalTimeline } from './report-timeline.js';
