import type { JsonObject } from '@future-agi/omega-core';
import { isCommit, object } from '../agents/analyst-safety.js';
import { checkoutFingerprint } from '../agents/engineer-audit.js';
import { analystEvidenceNormalizer, analystRedactor, baselineEvidenceNormalizer } from '../agents/migration-analyst.js';
import type { EngineeringResult } from '../agents/migration-engineer.js';
import { isMochaProbeCommand } from '../engine/mocha-probe.js';
import { extractExecutedTestCount } from '../engine/test-count.js';
import { decodeEngineeringDiagnostics, decodeProbeSkipReason } from '../engine/verification-diagnostics.js';
import type { CommandArgs } from '../engine/stage-command.js';
import { baselineExecutionIncomplete, readStageAOutput, runStageA } from '../engine/stage-runner.js';
import type { BaselineExperiment } from '../engine/stage-runner.js';
import { parseMigrationPlan, parseProbeManifest } from '../contracts/schemas.js';
import type { MigrationPlan, ProbeManifest } from '../contracts/schemas.js';
import { runMigrationAnalystWorkflow, verifyArchivedProbe } from './migration-analyst.js';
import type { MigrationAnalystWorkflowOptions } from './migration-analyst.js';
import { decodeAnalystDeferReason } from '../contracts/analyst-diagnostics.js';
import { analystOperation, AnalystWorkflowFailure } from './analyst-operation.js';
import { stageReceipt } from './upgrade-outcome.js';
import { UpgradeRecoveryRequired } from './upgrade-receipts.js';

export const json = (data: object): JsonObject => JSON.parse(JSON.stringify(data)) as JsonObject;
export function digest(value: unknown): value is string { return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value); }

export function suiteOnlyBaseline(options: MigrationAnalystWorkflowOptions): Promise<BaselineExperiment> {
  return runStageA(options.worktreePath, options.repo).then(baseline => {
    if (baselineExecutionIncomplete(baseline)) {
      const trace = analystOperation('behavioral-probe');
      throw new AnalystWorkflowFailure({ ...trace.failure(undefined), phase: 'probe-execution', failureClass: 'PROBE_SETUP_FAILED',
        writerLaunched: true, terminationVerified: false }, false);
    }
    const normalizeEvidence = baselineEvidenceNormalizer(analystRedactor(options, options.releaseOptions?.githubToken), true);
    const evidence = readStageAOutput(baseline, options.worktreePath, normalizeEvidence);
    return { testCommand: baseline.testCommand, normalizeEvidence, normalizedOutput: evidence?.normalizedOutput ?? '',
      ...(evidence ? { suiteComparison: evidence.suiteComparison } : {}),
      existingTestCount: extractExecutedTestCount(evidence?.suiteStdout ?? '') ?? extractExecutedTestCount(evidence?.suiteStderr ?? ''),
      result: baseline.result };
  });
}

type AnalystHandoff = { status: 'BASELINE_FAIL' } | { status: 'DEFERRED'; analystDeferReason?: string } |
  { status: 'BASELINE_PASS'; plan: MigrationPlan; baseline: BaselineExperiment; probe?: ProbeManifest };

export async function analyze(options: MigrationAnalystWorkflowOptions, beforeSuite?: () => Promise<void>): Promise<AnalystHandoff> {
  const { plan, probe, probeSkipDetail } = await runMigrationAnalystWorkflow(options);
  if (options.restoreOnly && probe.status !== 'passed') throw new UpgradeRecoveryRequired();
  const redact = analystRedactor(options, options.releaseOptions?.githubToken);
  if (plan.shouldDefer) {
    const reason = plan.deferReason && decodeAnalystDeferReason(redact(plan.deferReason).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' '));
    return { status: 'DEFERRED', ...(reason ? { analystDeferReason: reason } : {}) };
  }
  if (probe.status === 'skipped') await beforeSuite?.();
  const baseline = probe.status === 'passed' ? probe.baseline : await suiteOnlyBaseline(options);
  if (baseline.result.classification !== 'BASELINE_PASS' || !baseline.normalizedOutput) return { status: 'BASELINE_FAIL' };
  return { status: 'BASELINE_PASS', plan, baseline: { ...baseline, result: stageReceipt(baseline.result),
    ...(probe.status === 'skipped' && probe.reason !== 'deferred' ? { probeSkipReason: probeSkipDetail ?? probe.reason } : {}),
    normalizeDiagnosticEvidence: analystEvidenceNormalizer(redact) },
    ...(probe.status === 'passed' ? { probe: probe.probeManifest } : {}) };
}

export async function restoreAnalyst(data: Record<string, unknown>, options: MigrationAnalystWorkflowOptions): Promise<AnalystHandoff> {
  if (data.status === 'BASELINE_FAIL') return { status: data.status };
  if (data.status === 'DEFERRED') {
    const reason = decodeAnalystDeferReason(data.analystDeferReason);
    if (data.analystDeferReason !== undefined && (!reason || analystRedactor(options, options.releaseOptions?.githubToken)(reason) !== reason)) {
      throw new UpgradeRecoveryRequired();
    }
    return { status: data.status, ...(reason ? { analystDeferReason: reason } : {}) };
  }
  const plan = parseMigrationPlan(data.plan);
  const baseline = object(data.baseline);
  const result = stageReceipt(baseline?.result);
  const probe = data.probe === undefined ? undefined : parseProbeManifest(data.probe, 'upgrade probe');
  const args = baseline?.probeCommandArgs;
  if (data.status !== 'BASELINE_PASS' || !baseline || plan.shouldDefer || plan.idempotencyKey !== options.candidate.idempotencyKey ||
    result.stage !== 'ORIGINAL' || result.classification !== 'BASELINE_PASS' || !result.existingTestsPassed || (probe && !result.probeTestsPassed) ||
    baseline.testCommand !== options.repo.testCommand || typeof baseline.normalizedOutput !== 'string' ||
    !baseline.normalizedOutput.split('\n').every(digest)) throw new UpgradeRecoveryRequired();
  if (probe && (probe.idempotencyKey !== plan.idempotencyKey || !Array.isArray(args) || !args.every(arg => typeof arg === 'string') ||
    typeof args[0] !== 'string' || args.at(-1) !== probe.probeFilePath)) throw new UpgradeRecoveryRequired();
  const count = baseline.existingTestCount;
  const suite = object(baseline.suiteComparison);
  const suiteComparison = digest(suite?.exact) && digest(suite?.stable) ? { exact: suite.exact, stable: suite.stable } : undefined;
  if (baseline.suiteComparison !== undefined && !suiteComparison) throw new UpgradeRecoveryRequired();
  const argv: CommandArgs | undefined = probe && Array.isArray(args) && typeof args[0] === 'string' ? [args[0], ...args.slice(1)] : undefined;
  return { status: 'BASELINE_PASS', plan, baseline: { result, testCommand: options.repo.testCommand, normalizedOutput: baseline.normalizedOutput,
    normalizeEvidence: baselineEvidenceNormalizer(analystRedactor(options, options.releaseOptions?.githubToken), true),
    normalizeDiagnosticEvidence: analystEvidenceNormalizer(analystRedactor(options, options.releaseOptions?.githubToken)),
    ...(suiteComparison ? { suiteComparison } : {}),
    ...(!probe && baseline.probeSkipReason !== undefined ? { probeSkipReason: decodeProbeSkipReason(baseline.probeSkipReason) } : {}),
    ...(argv && probe ? { probeCommandArgs: argv, probeCaseNames: probe.testCaseNames } : {}),
    ...(probe && isMochaProbeCommand(argv) ? { probeTestCaseNames: probe.testCaseNames } : {}),
    ...(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? { existingTestCount: count } : {}) }, ...(probe ? { probe } : {}) };
}

export async function verifyAnalysis(options: MigrationAnalystWorkflowOptions, probe: ProbeManifest | undefined, verifyLive = true) {
  if (probe) await verifyArchivedProbe(options, probe, verifyLive);
}

export interface EngineerHandoff {
  engineering: EngineeringResult;
  fingerprint: string;
  tree?: string;
}
const statuses = ['CLEAN_UPGRADE', 'REPAIRED', 'INSTALL_FAIL', 'REPAIR_FAILED', 'CHEAT_ABORT', 'DEFERRED_UNEXPLAINED_OUTPUT', 'REPAIR_SETUP_ISOLATED', 'REPAIR_QUARANTINED'] as const;
export function terminalEngineering(status: EngineeringResult['status']) { return statuses.some(value => value === status); }
export function engineeredSuccess(result: EngineeringResult) { return result.status === 'CLEAN_UPGRADE' || result.status === 'REPAIRED'; }

export function restoreEngineer(data: Record<string, unknown>, maxRetries: number): EngineerHandoff {
  const raw = object(data.engineering);
  const status = statuses.find(value => value === raw?.status);
  const attempts = raw?.attempts;
  if (!raw || !status || typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 0 || attempts > maxRetries ||
    !digest(data.fingerprint) || (data.tree !== undefined && !isCommit(data.tree))) throw new UpgradeRecoveryRequired();
  // The receipt checksum binds the sanitized observations, including anti-cheat codes.
  let diagnostics: EngineeringResult['diagnostics'];
  try { diagnostics = raw.diagnostics === undefined ? undefined : decodeEngineeringDiagnostics(raw.diagnostics); }
  catch { throw new UpgradeRecoveryRequired(); }
  const engineering = { ...raw, ...(diagnostics ? { diagnostics } : {}) } as unknown as EngineeringResult;
  if (status === 'REPAIR_SETUP_ISOLATED') {
    const repair = diagnostics?.repairs?.[0];
    if (attempts !== 1 || diagnostics?.repairs?.length !== 1 || repair?.transport !== 'permission-denied' || repair.kind !== 'exit' ||
      repair.transportAttempts < 1 || repair.boundary !== 'repair-transport' || !repair.exitCode || engineering.antiCheatReport?.passed !== true ||
      engineering.failureReason !== 'EXECUTION_SETUP' || data.tree !== undefined ||
      !(engineering.unchangedSetupDependencies === 'absent' || digest(engineering.unchangedSetupDependencies))) throw new UpgradeRecoveryRequired();
  }
  if (status === 'REPAIR_QUARANTINED') {
    const repair = diagnostics?.repairs?.[0];
    if (attempts < 1 || !repair || repair.transport !== 'permission-denied' || repair.kind !== 'exit' ||
      repair.transportAttempts < 1 || repair.boundary !== 'repair-transport' || !repair.exitCode ||
      engineering.failureReason !== 'EXECUTION_SETUP' || data.tree !== undefined) throw new UpgradeRecoveryRequired();
  }
  if (engineeredSuccess(engineering) && (!isCommit(data.tree) || engineering.antiCheatReport?.passed !== true)) throw new UpgradeRecoveryRequired();
  return { engineering, fingerprint: data.fingerprint, ...(isCommit(data.tree) ? { tree: data.tree } : {}) };
}

export function fingerprint(path: string, probe?: ProbeManifest, bindProbe = true): Promise<string> {
  return checkoutFingerprint(path, probe, bindProbe).catch(() => { throw new UpgradeRecoveryRequired(); });
}
