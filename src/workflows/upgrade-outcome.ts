import { analystFailureReason } from '../contracts/analyst-diagnostics.js';
import type { AnalystFailureEvidence } from '../contracts/analyst-diagnostics.js';
import type { TokenUsage } from '../integrations/omega-runtime.js';
import { decodeEngineeringDiagnostics } from '../engine/verification-diagnostics.js';
import type { EngineeringDiagnostics } from '../engine/verification-diagnostics.js';
import type { WorktreeFailure } from '../engine/worktree-manager.js';
import { isCommit } from '../agents/analyst-safety.js';
import type { DiagnosisResult, IndependentReviewResult } from '../agents/independent-reviewer.js';
import type { EngineeringResult } from '../agents/migration-engineer.js';
import { parseStageExperimentResult } from '../contracts/schemas.js';
import type { StageExperimentResult, UpgradeCandidate } from '../contracts/schemas.js';
import type { UpgradeReportEntry, UpgradeReportStatus } from '../reports/report-types.js';
import type { LifecycleStatus, PrLifecycleResult } from './pr-lifecycle.js';
import type { UpgradeMemoryCheck } from './upgrade-memory.js';
import { validatedPrUrl } from './upgrade-memory.js';

const quarantineReasons = new Map<string, string>([
  ['ANALYST_FAILED', 'The Analyst failed before engineering; this candidate was safely isolated.'],
  ['CANDIDATE_TIMEOUT', 'The candidate deadline expired; no unresolved mutation was found.'],
  ['REVIEW_TIMEOUT', 'The independent reviewer did not respond before its deadline.'],
  ['REMOTE_READ_FAILED', 'Remote verification could not be read; no unconfirmed mutation was found.'],
  ['KEPT_DRAFT_REMOTE_READ_FAILED', 'The existing draft was retained because remote verification could not be read.'],
  ['REPAIR_SETUP_ISOLATED', 'Tirion denied permission before a verified repair. Review the headless permission policy before trying another run.'],
  ['REPAIR_QUARANTINED', 'Tirion stopped with permission denied after modifying this candidate worktree. The worktree was preserved and this candidate was quarantined so the shift could continue.'],
  ['BASELINE_PREPARATION_FAILED', 'Baseline dependency preparation failed before analysis.'],
  ['LIFECYCLE_FAILED', 'The pull request lifecycle did not complete.'],
  ['PROMOTION_STATE_UNCERTAIN', 'The remote promotion could not be confirmed.'],
  ['INVALID_HANDOFF', 'The upgrade handoff was rejected.'],
  ['KEPT_DRAFT_HEAD_DRIFT', 'The draft or reviewed head changed during verification.'],
]);

export function quarantineReason(status: unknown): string | undefined {
  return typeof status === 'string' ? quarantineReasons.get(status) : undefined;
}

export const reportStatuses = ['PROMOTED_READY', 'KEPT_DRAFT_SONAR_FAILED', 'KEPT_DRAFT_SONAR_TIMEOUT',
  'KEPT_DRAFT_REVIEW_REJECTED', 'CLEAN_UPGRADE', 'REPAIRED', 'DEFERRED', 'REPAIR_FAILED', 'INSTALL_FAIL', 'CHEAT_ABORT',
  'BASELINE_FAIL', 'BASELINE_PREPARATION_FAILED', 'ANALYST_FAILED', 'RECOVERY_REQUIRED', 'LIFECYCLE_FAILED', 'PROMOTION_STATE_UNCERTAIN',
  'INVALID_HANDOFF', 'KEPT_DRAFT_HEAD_DRIFT', 'DEFERRED_UNEXPLAINED_OUTPUT', 'REPAIR_SETUP_ISOLATED', 'REPAIR_QUARANTINED', 'CANDIDATE_TIMEOUT', 'REVIEW_TIMEOUT', 'REMOTE_READ_FAILED', 'KEPT_DRAFT_REMOTE_READ_FAILED'] as const satisfies readonly UpgradeReportStatus[];
export type UpgradePipelineStatus = UpgradeReportStatus | LifecycleStatus | 'SKIPPED_BY_MEMORY' | 'BASELINE_FAIL' | 'BASELINE_PREPARATION_FAILED'
  | 'CANDIDATE_TIMEOUT' | 'OPERATOR_SHUTDOWN' | 'REMOTE_READ_FAILED' | 'KEPT_DRAFT_REMOTE_READ_FAILED';
export interface UpgradePipelineResult {
  recoveredRegressionAttempts?: number[];
  behaviorCases?: string[];
  cleanInstall?: NonNullable<PrLifecycleResult['cleanInstall']>;
  sonarComparison?: NonNullable<PrLifecycleResult['sonarComparison']>;
  runId: string;
  candidate: UpgradeCandidate;
  repoName: string;
  baseRef: string;
  status: UpgradePipelineStatus;
  worktreeFailure?: WorktreeFailure;
  analystFailure?: AnalystFailureEvidence;
  analystDeferReason?: string;
  engineeringDiagnostics?: EngineeringDiagnostics;
  recordedAt: string;
  durationMs?: number;
  tokenUsage?: TokenUsage | null;
  attemptsUsed: number;
  headSha: string | null;
  pr?: { url: string; number: number };
  probeDigest?: string;
  stages?: { original?: StageExperimentResult; raw?: StageExperimentResult; repaired?: StageExperimentResult };
  antiCheat?: NonNullable<EngineeringResult['antiCheatReport']>;
  sonar?: { status: 'OK' | 'ERROR' | 'NONE' | 'TIMEOUT'; analyzedHeadSha: string | null; matchesExpectedHead: boolean; newIssuesCount?: number };
  review?: ReturnType<typeof reviewReceipt>;
  diagnosis?: Pick<DiagnosisResult, 'rootCauseCategory' | 'recommendation' | 'llmInvoked'>;
  memory?: UpgradeMemoryCheck;
}

export function stageReceipt(value: unknown): StageExperimentResult {
  const stage = parseStageExperimentResult(value);
  return { ...stage, normalizedDiffSummary: 'Detailed output was not retained' };
}

export function engineeringReceipt(result: EngineeringResult): EngineeringResult {
  const { status, attempts, stageBResult, stageCResult, lastStageCResult, antiCheatReport, lastAntiCheatReport, failureReason } = result;
  const audit = antiCheatReport ?? lastAntiCheatReport;
  return { status, attempts, ...(failureReason ? { failureReason } : {}),
    ...(result.diagnostics ? { diagnostics: decodeEngineeringDiagnostics(result.diagnostics) } : {}),
    ...(status === 'REPAIR_SETUP_ISOLATED' && result.unchangedSetupDependencies ? { unchangedSetupDependencies: result.unchangedSetupDependencies } : {}),
    ...(result.recoveredRegressionAttempts ? { recoveredRegressionAttempts: result.recoveredRegressionAttempts } : {}),
    ...(result.candidateTestCount === undefined ? {} : { candidateTestCount: result.candidateTestCount }),
    ...(stageBResult ? { stageBResult: stageReceipt(stageBResult) } : {}),
    ...(stageCResult ? { stageCResult: stageReceipt(stageCResult) } : {}),
    ...(lastStageCResult ? { lastStageCResult: stageReceipt(lastStageCResult) } : {}),
    ...(audit ? { antiCheatReport: { passed: audit.passed, checkedFiles: [], violations: [...new Set(audit.violations.map(v => v.code))]
      .map(code => ({ code, filePath: '', snippet: '', message: 'Violation recorded during verification' })) } } : {}) };
}

export function reviewReceipt(result: IndependentReviewResult) {
  return { decision: result.decision, classification: result.verdict?.classification ?? null, confidence: result.verdict?.confidence ?? null,
    deterministicGatePassed: result.deterministicGatePassed, canPromoteToReady: result.canPromoteToReady,
    blockingCodes: result.blockingCodes, llmInvoked: result.llmInvoked, blockerCount: result.findings.filter(v => v.severity === 'BLOCKER').length };
}

export function lifecycleReceipt(result: PrLifecycleResult): Partial<UpgradePipelineResult> {
  const { status, attemptsUsed, headSha, pullRequest, sonarSnapshot, reviewResult } = result;
  const url = validatedPrUrl(pullRequest?.url);
  return { status, attemptsUsed, headSha: isCommit(headSha) ? headSha : null,
    ...(result.cleanInstall ? { cleanInstall: result.cleanInstall } : {}),
    ...(result.sonarComparison ? { sonarComparison: result.sonarComparison } : {}),
    ...(url && pullRequest && Number.isSafeInteger(pullRequest.number) && pullRequest.number > 0 ? { pr: { url, number: pullRequest.number } } : {}),
    ...(sonarSnapshot ? { sonar: { status: sonarSnapshot.status, analyzedHeadSha: isCommit(sonarSnapshot.analyzedHeadSha) ? sonarSnapshot.analyzedHeadSha : null,
      matchesExpectedHead: sonarSnapshot.matchesExpectedHead,
      ...(sonarSnapshot.newIssuesCount === undefined ? {} : { newIssuesCount: sonarSnapshot.newIssuesCount }) } } : {}), ...(reviewResult ? { review: reviewReceipt(reviewResult) } : {}) };
}

export function toUpgradeReportEntry(result: UpgradePipelineResult): UpgradeReportEntry | undefined {
  const status = reportStatuses.find(value => value === result.status);
  if (!status) return undefined;
  if ((status === 'CLEAN_UPGRADE' || status === 'REPAIRED') && result.review &&
    (result.review.decision !== 'APPROVE' || !result.review.deterministicGatePassed)) return undefined;
  const { candidate, repoName, headSha, pr, attemptsUsed, probeDigest, stages, antiCheat, sonar, review, diagnosis, recordedAt } = result;
  const { idempotencyKey, packageName, currentVersion, targetVersion } = candidate;
  const analystReason = result.analystFailure ? analystFailureReason(result.analystFailure) : result.analystDeferReason;
  return { idempotencyKey, packageName, currentVersion, targetVersion, repoName, status, headSha, attemptsUsed, durationMs: result.durationMs ?? null, tokenUsage: result.tokenUsage ?? null,
    ...(pr ? { prUrl: pr.url, prNumber: pr.number } : {}), ...(probeDigest ? { probeDigest } : {}),
    ...(analystReason ? { analystReason } : {}),
    ...(result.engineeringDiagnostics ? { engineeringDiagnostics: decodeEngineeringDiagnostics(result.engineeringDiagnostics) } : {}),
    stageSummary: { ...(stages?.original ? { original: stages.original.classification } : {}),
      ...(stages?.raw ? { rawUpgrade: stages.raw.classification } : {}), ...(stages?.repaired ? { repairedUpgrade: stages.repaired.classification } : {}) },
    antiCheatPassed: antiCheat?.passed ?? null, antiCheatViolations: antiCheat?.violations ?? [],
    sonarGate: { status: sonar?.status === 'TIMEOUT' ? 'PENDING' : sonar?.status ?? 'UNRECORDED', analyzedHeadSha: sonar?.analyzedHeadSha ?? null,
      matchesExpectedHead: sonar?.matchesExpectedHead ?? false,
      ...(sonar?.newIssuesCount === undefined ? {} : { newIssuesCount: sonar.newIssuesCount }) },
    reviewerSummary: { decision: review?.classification ?? null, canPromoteToReady: review?.canPromoteToReady ?? null,
      ...(review?.confidence != null ? { confidence: review.confidence } : {}), blockerCount: review?.blockerCount ?? null,
      summary: review?.decision ?? 'Not reviewed' }, ...(diagnosis ? { diagnosis: diagnosis.rootCauseCategory } : {}),
    seenCount: 1, firstSeenAt: recordedAt, lastSeenAt: recordedAt };
}
