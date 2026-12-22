import { isCommit, object } from '../agents/analyst-safety.js';
import { causes } from '../agents/independent-reviewer.js';
import { UPGRADE_OUTCOMES } from '../contracts/schemas.js';
import { antiCheatViolationCodes } from '../engine/anti-cheat.js';
import type { AntiCheatViolationCode } from '../engine/anti-cheat.js';
import { decodeEngineeringDiagnostics } from '../engine/verification-diagnostics.js';
import type { StageDiagnostics } from '../engine/verification-diagnostics.js';
import type { StageExperimentResult } from '../contracts/schemas.js';
import type { BehavioralEvidence, SonarComparison, StageObservation, StageSummary, UpgradeReportEntry } from '../reports/report-types.js';
import type { UpgradePipelineResult } from './upgrade-outcome.js';

interface RecordedEvidence {
  stageSummary: Omit<StageSummary, 'normalizedDiffSummary'>;
  antiCheatPassed?: boolean;
  violationCodes: AntiCheatViolationCode[];
  probeDigest?: string;
  sonar?: NonNullable<UpgradePipelineResult['sonar']>;
  diagnosis?: typeof causes[number];
  canPromoteToReady?: boolean;
  behavior?: BehavioralEvidence;
  engineeringDiagnostics?: UpgradePipelineResult['engineeringDiagnostics'];
  sonarComparison?: SonarComparison;
  reviewOutcome?: 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES';
  reviewCodes?: string[];
  reviewerInvoked?: boolean;
  recoveredAttempts?: number[];
}

function stageObservation(stage: StageExperimentResult | undefined, locked: boolean, diagnostics?: StageDiagnostics): StageObservation | undefined {
  if (!stage && !diagnostics) return undefined;
  const completed = !!stage && ['BASELINE_PASS', 'CLEAN_UPGRADE', 'BEHAVIORAL_REGRESSION'].includes(stage.classification);
  const state = (value: StageDiagnostics['suite']): StageObservation['suite'] => value === 'incomplete' ? 'not-run' : value;
  const suite = diagnostics ? state(diagnostics.suite) : stage?.existingTestsPassed ? 'passed' : completed ? 'failed' : 'not-run';
  const probe = !locked ? 'not-run' : diagnostics ? state(diagnostics.probe) : stage?.probeTestsPassed ? 'passed' : completed ? 'failed' : 'not-run';
  const observation = suite === 'passed' && probe === 'failed' ? 'Existing suite passed; the locked probe did not pass.'
    : suite === 'passed' && probe === 'passed' ? 'Existing suite and locked probe passed.'
    : suite === 'passed' ? 'Existing suite passed.' : undefined;
  return { suite, probe, ...(observation ? { observation } : {}) };
}

function recordedBehavior(result: UpgradePipelineResult): BehavioralEvidence | undefined {
  if (!result.stages && !result.cleanInstall) return undefined;
  const locked = !!result.probeDigest;
  const stages = result.stages;
  const original = stages?.original && stageObservation(stages.original, locked);
  const rawEvidence = result.engineeringDiagnostics?.raw;
  const raw = stageObservation(stages?.raw, locked, rawEvidence);
  const repaired = stageObservation(stages?.repaired, locked, result.engineeringDiagnostics?.repaired);
  const clean = result.cleanInstall;
  return {
    ...(original ? { original } : {}), ...(raw ? { raw } : {}), ...(repaired ? { repaired } : {}),
    ...(result.behaviorCases?.length ? { affectedBehavior: result.behaviorCases.join('; ').slice(0, 520) } : {}),
    ...(original?.probe === 'passed' && raw?.suite === 'passed' &&
      (raw.probe === 'failed' || rawEvidence?.category === 'PROBE_OUTPUT_CHANGED') ? { probeDetectedChange: true } : {}),
    ...(locked && clean?.result === 'passed' && clean.probeDigest === result.probeDigest ? { probeIntegrity: 'verified' } : {}),
    ...(clean ? { cleanInstall: clean } : {}),
  };
}

export function recordedUpgradeEvidence(result: UpgradePipelineResult, entry: UpgradeReportEntry): RecordedEvidence {
  const { original, rawUpgrade, repairedUpgrade } = entry.stageSummary;
  const stageSummary = { ...(original ? { original } : {}), ...(rawUpgrade ? { rawUpgrade } : {}),
    ...(repairedUpgrade ? { repairedUpgrade } : {}) };
  const behavior = recordedBehavior(result);
  return { stageSummary,
    ...(behavior ? { behavior } : {}),
    ...(result.engineeringDiagnostics ? { engineeringDiagnostics: decodeEngineeringDiagnostics(result.engineeringDiagnostics) } : {}),
    ...(result.sonarComparison ? { sonarComparison: result.sonarComparison } : {}),
    ...(result.review ? { reviewOutcome: result.review.decision, reviewCodes: result.review.blockingCodes, reviewerInvoked: result.review.llmInvoked } : {}),
    ...(result.recoveredRegressionAttempts?.length ? { recoveredAttempts: result.recoveredRegressionAttempts } : {}),
    ...(result.antiCheat ? { antiCheatPassed: result.antiCheat.passed } : {}),
    violationCodes: [...new Set(entry.antiCheatViolations.map(({ code }) => code))],
    ...(result.probeDigest ? { probeDigest: result.probeDigest } : {}),
    ...(result.sonar ? { sonar: result.sonar } : {}),
    ...(result.diagnosis ? { diagnosis: result.diagnosis.rootCauseCategory } : {}),
    ...(result.review ? { canPromoteToReady: result.review.canPromoteToReady } : {}),
  };
}

function exactObject(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const row = object(value);
  if (!row || Object.keys(row).some(key => !fields.includes(key))) throw new Error('Invalid recorded upgrade evidence');
  return row;
}

function optionalChoice<T extends string>(value: unknown, choices: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  const valid = choices.find(choice => choice === value);
  if (!valid) throw new Error('Invalid recorded upgrade evidence value');
  return valid;
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined || typeof value === 'boolean') return value;
  throw new Error('Invalid recorded upgrade evidence flag');
}

function decodeStages(value: unknown): RecordedEvidence['stageSummary'] {
  const row = exactObject(value, ['original', 'rawUpgrade', 'repairedUpgrade']);
  const original = optionalChoice(row.original, ['BASELINE_PASS', 'BASELINE_FAIL'] as const);
  const rawUpgrade = optionalChoice(row.rawUpgrade, UPGRADE_OUTCOMES);
  const repairedUpgrade = optionalChoice(row.repairedUpgrade, UPGRADE_OUTCOMES);
  return { ...(original ? { original } : {}), ...(rawUpgrade ? { rawUpgrade } : {}), ...(repairedUpgrade ? { repairedUpgrade } : {}) };
}

function decodeSonar(value: unknown): RecordedEvidence['sonar'] {
  if (value === undefined) return undefined;
  const row = exactObject(value, ['status', 'analyzedHeadSha', 'matchesExpectedHead', 'newIssuesCount']);
  const status = optionalChoice(row.status, ['OK', 'ERROR', 'NONE', 'TIMEOUT'] as const);
  const { analyzedHeadSha, matchesExpectedHead, newIssuesCount } = row;
  if (!status || (analyzedHeadSha !== null && !isCommit(analyzedHeadSha)) || typeof matchesExpectedHead !== 'boolean' ||
    (matchesExpectedHead && analyzedHeadSha === null) ||
    (newIssuesCount !== undefined && (typeof newIssuesCount !== 'number' || !Number.isSafeInteger(newIssuesCount) || newIssuesCount < 0))) {
    throw new Error('Invalid recorded SonarQube evidence');
  }
  return { status, analyzedHeadSha, matchesExpectedHead, ...(newIssuesCount === undefined ? {} : { newIssuesCount }) };
}

function decodeViolationCodes(value: unknown): AntiCheatViolationCode[] {
  if (!Array.isArray(value) || value.length > antiCheatViolationCodes.length) throw new Error('Invalid recorded anti-cheat codes');
  return value.map((code: unknown) => {
    const known = optionalChoice(code, antiCheatViolationCodes);
    if (!known) throw new Error('Missing recorded anti-cheat code');
    return known;
  });
}

function text(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max) throw new Error('Invalid recorded evidence text');
  return value;
}

function list<T>(value: unknown, max: number, decode: (item: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('Invalid recorded evidence list');
  return value.map(decode);
}

function decodeObservation(value: unknown): StageObservation {
  const row = exactObject(value, ['suite', 'probe', 'observation']);
  const states = ['passed', 'failed', 'not-run'] as const;
  const suite = optionalChoice(row.suite, states), probe = optionalChoice(row.probe, states);
  if (!suite || !probe) throw new Error('Missing stage observation');
  return { suite, probe, ...(row.observation === undefined ? {} : { observation: text(row.observation, 520) }) };
}

function decodeBehavior(value: unknown): BehavioralEvidence {
  const row = exactObject(value, ['original', 'raw', 'repaired', 'affectedBehavior', 'probeDetectedChange', 'probeIntegrity', 'cleanInstall']);
  const result: BehavioralEvidence = {};
  for (const stage of ['original', 'raw', 'repaired'] as const) if (row[stage] !== undefined) result[stage] = decodeObservation(row[stage]);
  if (row.affectedBehavior !== undefined) result.affectedBehavior = text(row.affectedBehavior, 520);
  const change = optionalBoolean(row.probeDetectedChange);
  if (change !== undefined) result.probeDetectedChange = change;
  const integrity = optionalChoice(row.probeIntegrity, ['verified', 'failed', 'unverified'] as const);
  if (integrity) result.probeIntegrity = integrity;
  if (row.cleanInstall !== undefined) {
    const { head, tree, probeDigest, result: status } = exactObject(row.cleanInstall, ['head', 'tree', 'probeDigest', 'result']);
    if (!isCommit(head) || !isCommit(tree) || (status !== 'passed' && status !== 'failed') ||
      (probeDigest !== null && (typeof probeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(probeDigest)))) throw new Error('Invalid clean-install proof');
    result.cleanInstall = { head, tree, probeDigest, result: status };
  }
  return result;
}

function decodeComparison(value: unknown): SonarComparison {
  const row = exactObject(value, ['originalHead', 'attempt', 'conditions', 'issues']);
  const { originalHead, attempt } = row;
  if (!isCommit(originalHead) || typeof attempt !== 'number' || ![1, 2, 3].includes(attempt)) throw new Error('Invalid Sonar repair proof');
  return { originalHead, attempt, conditions: list(row.conditions, 10, value => text(value, 400)), issues: list(row.issues, 12, value => {
    const issue = exactObject(value, ['key', 'rule', 'disposition']);
    if (issue.disposition !== 'unverified') throw new Error('Unproven Sonar issue disposition');
    return { key: text(issue.key, 120), rule: text(issue.rule, 120), disposition: issue.disposition };
  }) };
}

export function decodeUpgradeEvidence(value: unknown): RecordedEvidence {
  const row = exactObject(value, ['stageSummary', 'antiCheatPassed', 'violationCodes', 'probeDigest', 'sonar', 'diagnosis', 'canPromoteToReady',
    'behavior', 'sonarComparison', 'reviewOutcome', 'reviewCodes', 'reviewerInvoked', 'recoveredAttempts', 'engineeringDiagnostics']);
  const stageSummary = decodeStages(row.stageSummary);
  const violationCodes = decodeViolationCodes(row.violationCodes);
  const antiCheatPassed = optionalBoolean(row.antiCheatPassed);
  const canPromoteToReady = optionalBoolean(row.canPromoteToReady);
  const sonar = decodeSonar(row.sonar);
  const diagnosis = optionalChoice(row.diagnosis, causes);
  const probeDigest = row.probeDigest;
  if (probeDigest !== undefined && (typeof probeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(probeDigest))) {
    throw new Error('Invalid recorded probe digest');
  }
  const reviewOutcome = optionalChoice(row.reviewOutcome, ['APPROVE', 'REJECT', 'REQUEST_CHANGES'] as const);
  const reviewerInvoked = optionalBoolean(row.reviewerInvoked);
  return { stageSummary, violationCodes,
    ...(row.behavior === undefined ? {} : { behavior: decodeBehavior(row.behavior) }),
    ...(row.engineeringDiagnostics === undefined ? {} : { engineeringDiagnostics: decodeEngineeringDiagnostics(row.engineeringDiagnostics) }),
    ...(row.sonarComparison === undefined ? {} : { sonarComparison: decodeComparison(row.sonarComparison) }),
    ...(reviewOutcome ? { reviewOutcome } : {}), ...(reviewerInvoked === undefined ? {} : { reviewerInvoked }),
    ...(row.reviewCodes === undefined ? {} : { reviewCodes: list(row.reviewCodes, 30, value => text(value, 80)) }),
    ...(row.recoveredAttempts === undefined ? {} : { recoveredAttempts: list(row.recoveredAttempts, 3, value => {
      if (typeof value !== 'number' || ![1, 2, 3].includes(value)) throw new Error('Invalid recovered attempt');
      return value;
    }) }),
    ...(antiCheatPassed === undefined ? {} : { antiCheatPassed }),
    ...(canPromoteToReady === undefined ? {} : { canPromoteToReady }), ...(probeDigest ? { probeDigest } : {}),
    ...(sonar ? { sonar } : {}), ...(diagnosis ? { diagnosis } : {}) };
}

export function applyRecordedEvidence(entry: UpgradeReportEntry, evidence: RecordedEvidence): void {
  entry.stageSummary = evidence.stageSummary;
  entry.antiCheatPassed = evidence.antiCheatPassed ?? null;
  entry.antiCheatViolations = evidence.violationCodes.map(code => ({ code, filePath: '', snippet: '', message: 'Blocked by anti-cheat verification' }));
  entry.reviewerSummary.canPromoteToReady = evidence.canPromoteToReady ?? null;
  if (evidence.diagnosis) entry.diagnosis = evidence.diagnosis;
  if (evidence.behavior) entry.behavioralEvidence = evidence.behavior;
  if (evidence.engineeringDiagnostics) entry.engineeringDiagnostics = evidence.engineeringDiagnostics;
  if (evidence.sonarComparison) entry.sonarComparison = evidence.sonarComparison;
  if (evidence.reviewOutcome) entry.reviewerSummary.summary = [evidence.reviewOutcome, ...evidence.reviewCodes ?? []].join(' · ');
  if (evidence.reviewerInvoked !== undefined) entry.reviewerInvoked = evidence.reviewerInvoked;
  if (evidence.recoveredAttempts) entry.recoveredAttempts = evidence.recoveredAttempts;
}
