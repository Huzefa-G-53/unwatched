import { isCommit, object } from '../agents/analyst-safety.js';
import { causes } from '../agents/independent-reviewer.js';
import { UPGRADE_OUTCOMES } from '../contracts/schemas.js';
import { antiCheatViolationCodes } from '../engine/anti-cheat.js';
import type { AntiCheatViolationCode } from '../engine/anti-cheat.js';
import type { StageSummary, UpgradeReportEntry } from '../reports/report-types.js';
import type { UpgradePipelineResult } from './upgrade-outcome.js';

interface RecordedEvidence {
  stageSummary: Omit<StageSummary, 'normalizedDiffSummary'>;
  antiCheatPassed?: boolean;
  violationCodes: AntiCheatViolationCode[];
  probeDigest?: string;
  sonar?: NonNullable<UpgradePipelineResult['sonar']>;
  diagnosis?: typeof causes[number];
  canPromoteToReady?: boolean;
}

export function recordedUpgradeEvidence(result: UpgradePipelineResult, entry: UpgradeReportEntry): RecordedEvidence {
  const { original, rawUpgrade, repairedUpgrade } = entry.stageSummary;
  const stageSummary = { ...(original ? { original } : {}), ...(rawUpgrade ? { rawUpgrade } : {}),
    ...(repairedUpgrade ? { repairedUpgrade } : {}) };
  return { stageSummary,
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

export function decodeUpgradeEvidence(value: unknown): RecordedEvidence {
  const row = exactObject(value, ['stageSummary', 'antiCheatPassed', 'violationCodes', 'probeDigest', 'sonar', 'diagnosis', 'canPromoteToReady']);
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
  return { stageSummary, violationCodes, ...(antiCheatPassed === undefined ? {} : { antiCheatPassed }),
    ...(canPromoteToReady === undefined ? {} : { canPromoteToReady }), ...(probeDigest ? { probeDigest } : {}),
    ...(sonar ? { sonar } : {}), ...(diagnosis ? { diagnosis } : {}) };
}

export function applyRecordedEvidence(entry: UpgradeReportEntry, evidence: RecordedEvidence): void {
  entry.stageSummary = evidence.stageSummary;
  entry.antiCheatPassed = evidence.antiCheatPassed ?? null;
  entry.antiCheatViolations = evidence.violationCodes.map(code => ({ code, filePath: '', snippet: '', message: 'Blocked by anti-cheat verification' }));
  entry.reviewerSummary.canPromoteToReady = evidence.canPromoteToReady ?? null;
  if (evidence.diagnosis) entry.diagnosis = evidence.diagnosis;
}
