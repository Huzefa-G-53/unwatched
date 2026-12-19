import { bool, bounded, count, httpUrl, invalid, list, matches, nonNegative, nullable, oneOf, record, text, timestamp } from './validation.js';

export const WIP_CAP = 3;
export const MAX_RETRIES = 3;
export const STAGES = ['ORIGINAL', 'RAW_UPGRADE', 'REPAIRED_UPGRADE'] as const;
export const UPGRADE_OUTCOMES = ['INSTALL_FAIL', 'COMPILE_FAIL', 'RUNTIME_CRASH', 'BEHAVIORAL_REGRESSION', 'CLEAN_UPGRADE'] as const;
export const REVIEW_OUTCOMES = ['REGRESSION_FIXABLE', 'INTENTIONAL_UPSTREAM_CHANGE', 'NOISE_FALSE_POSITIVE', 'SHORTCUT_DETECTED'] as const;
export const UPGRADE_STATES = ['DISCOVERED', 'PLANNED', 'PROBED', 'BASELINED', 'RAW_TESTED', 'REPAIRING', 'VERIFIED', 'PR_DRAFT', 'READY', 'QUARANTINED', 'FAILED'] as const;
export const SONAR_GATE_STATUSES = ['PENDING', 'OK', 'ERROR', 'NONE'] as const;
export const SEMVER_DIFFS = ['major', 'minor', 'patch', 'prerelease'] as const;

export interface TargetRepoConfig {
  id: string;
  name: string;
  repoUrl: string;
  localPath: string;
  baseBranch: string;
  testCommand: string;
  sonarProjectKey: string;
  maxOpenPrs: number;
}

export interface UpgradeCandidate {
  idempotencyKey: string;
  repoId: string;
  packageName: string;
  currentVersion: string;
  targetVersion: string;
  semverDiff: (typeof SEMVER_DIFFS)[number];
  advisoryCount: number;
  priorityScore: number;
}

export interface MigrationPlan {
  idempotencyKey: string;
  breakingChanges: string[];
  affectedFiles: string[];
  sonarRiskNotes: string[];
  shouldDefer: boolean;
  deferReason: string | null;
}

export interface ProbeManifest {
  idempotencyKey: string;
  probeFilePath: string;
  probeSha256: string;
  testCaseNames: string[];
}

export interface StageExperimentResult {
  stage: (typeof STAGES)[number];
  classification: (typeof UPGRADE_OUTCOMES)[number] | 'BASELINE_PASS' | 'BASELINE_FAIL';
  existingTestsPassed: boolean;
  probeTestsPassed: boolean;
  normalizedDiffSummary: string;
  durationMs: number;
}

export interface ReviewVerdict {
  classification: (typeof REVIEW_OUTCOMES)[number];
  confidence: number;
  evidence: string[];
  repairGuidance: string | null;
  deferReason: string | null;
}

export interface UpgradeCheckpoint {
  idempotencyKey: string;
  state: (typeof UPGRADE_STATES)[number];
  attemptCount: number;
  worktreePath: string;
  branchName: string;
  prNumber: number | null;
  sonarGateStatus: (typeof SONAR_GATE_STATUSES)[number];
  stageHistory: StageExperimentResult[];
  lastError: string | null;
  updatedAt: string;
}

export interface UpgradedPr { idempotencyKey: string; number: number; url: string }
export interface QuarantinedItem { idempotencyKey: string; reason: string }

export interface MorningReportSummary {
  runId: string;
  candidatesDiscovered: number;
  upgradesAttempted: number;
  upgradesCompleted: number;
  upgradedPrs: UpgradedPr[];
  regressionsCaught: number;
  regressionsRepaired: number;
  quarantinedItems: QuarantinedItem[];
  crashRecoveries: number;
  totalDurationMs: number;
  totalCostUsd: number;
}

const strings = list(text);
const maybeText = nullable(text);
const repoId = matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'a lowercase repository slug');
const sha256 = matches(/^[a-f0-9]{64}$/, 'a lowercase SHA-256 digest');
const prNumber = bounded(count, 1, Number.MAX_SAFE_INTEGER);

export const parseTargetRepoConfig = record<TargetRepoConfig>({
  id: repoId, name: text, repoUrl: httpUrl, localPath: text, baseBranch: text,
  testCommand: text, sonarProjectKey: text, maxOpenPrs: bounded(count, 1, WIP_CAP),
});
export const parseUpgradeCandidate = record<UpgradeCandidate>({
  idempotencyKey: text, repoId, packageName: text, currentVersion: text, targetVersion: text,
  semverDiff: oneOf(SEMVER_DIFFS), advisoryCount: count, priorityScore: nonNegative,
});
const migrationPlan = record<MigrationPlan>({
  idempotencyKey: text, breakingChanges: strings, affectedFiles: strings,
  sonarRiskNotes: strings, shouldDefer: bool, deferReason: maybeText,
});
export function parseMigrationPlan(value: unknown, path = 'MigrationPlan'): MigrationPlan {
  const plan = migrationPlan(value, path);
  if (plan.shouldDefer !== (plan.deferReason !== null)) invalid(`${path}.deferReason`, 'a reason only when deferred');
  return plan;
}
export const parseProbeManifest = record<ProbeManifest>({
  idempotencyKey: text, probeFilePath: text, probeSha256: sha256, testCaseNames: strings,
});
const stageResult = record<StageExperimentResult>({
  stage: oneOf(STAGES), classification: oneOf([...UPGRADE_OUTCOMES, 'BASELINE_PASS', 'BASELINE_FAIL']),
  existingTestsPassed: bool, probeTestsPassed: bool, normalizedDiffSummary: text, durationMs: nonNegative,
});
export function parseStageExperimentResult(value: unknown, path = 'StageExperimentResult'): StageExperimentResult {
  const result = stageResult(value, path);
  const baseline = result.classification === 'BASELINE_PASS' || result.classification === 'BASELINE_FAIL';
  if (baseline !== (result.stage === 'ORIGINAL')) invalid(`${path}.classification`, 'an outcome for the specified stage');
  return result;
}
export const parseReviewVerdict = record<ReviewVerdict>({
  classification: oneOf(REVIEW_OUTCOMES), confidence: bounded(nonNegative, 0, 1),
  evidence: strings, repairGuidance: maybeText, deferReason: maybeText,
});
export const parseUpgradeCheckpoint = record<UpgradeCheckpoint>({
  idempotencyKey: text, state: oneOf(UPGRADE_STATES), attemptCount: bounded(count, 0, MAX_RETRIES),
  worktreePath: text, branchName: text, prNumber: nullable(prNumber), sonarGateStatus: oneOf(SONAR_GATE_STATUSES),
  stageHistory: list(parseStageExperimentResult), lastError: maybeText, updatedAt: timestamp,
});
export const parseMorningReportSummary = record<MorningReportSummary>({
  runId: text, candidatesDiscovered: count, upgradesAttempted: count, upgradesCompleted: count,
  upgradedPrs: list(record<UpgradedPr>({ idempotencyKey: text, number: prNumber, url: httpUrl })),
  regressionsCaught: count, regressionsRepaired: count,
  quarantinedItems: list(record<QuarantinedItem>({ idempotencyKey: text, reason: text })),
  crashRecoveries: count, totalDurationMs: nonNegative, totalCostUsd: nonNegative,
});
