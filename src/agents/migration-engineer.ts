import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_RETRIES, parseMigrationPlan, parseProbeManifest, parseStageExperimentResult, parseTargetRepoConfig,
  parseUpgradeCandidate } from '../contracts/schemas.js';
import type { MigrationPlan, StageExperimentResult, TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { parseTestCommand } from '../engine/stage-command.js';
import { extractExecutedTestCount } from '../engine/anti-cheat.js';
import { normalizeOutput } from '../engine/normalizer.js';
import type { AntiCheatReport, AntiCheatViolationCode } from '../engine/anti-cheat.js';
import { installRawDependencies } from '../engine/raw-upgrade.js';
import type { Installer } from '../engine/raw-upgrade.js';
import { baselineExecutionIncomplete, readStageAOutput, readUpgradeEvidence, runStageB, runStageC } from '../engine/stage-runner.js';
import type { BaselineExperiment } from '../engine/stage-runner.js';
import type { SonarIssue } from '../integrations/sonarqube-client.js';
import { isPackageName, upgradeDifference } from '../engine/upgrade-identity.js';
import { isCommit, isSafeRelativePath } from './analyst-safety.js';
import { auditUpgrade, assertInitialCheckout, authorizeWorktree, checkoutFingerprint, effectiveLockfile, engineerGit, fatalReport, hasRepairChanges, isVerificationPath, probeIntact, reject } from './engineer-audit.js';
import type { AuditContext, NpmLockfile } from './engineer-audit.js';
import { buildRegressionRepairPrompt, buildSonarRepairPrompt } from './engineer-prompts.js';
import type { SonarFailingCondition } from './engineer-prompts.js';
import { analystEvidenceNormalizer } from './migration-analyst.js';
import type { BehavioralProbeResult } from './migration-analyst.js';
import { hasTirionSonarBinding, repairRedactor, runTirionRepair } from './tirion-runner.js';
import type { TirionExecutor, TirionRepairResult } from './tirion-runner.js';
import type { UpgradeStageResult } from '../engine/stage-runner.js';
import type { EngineeringDiagnostics, RepairDiagnostics, StageDiagnostics } from '../engine/verification-diagnostics.js';
import { ProcessTerminationUnconfirmed } from '../engine/process-tree.js';
import { installedDependencyFingerprint } from './repair-execution-inputs.js';

import { candidateBudget } from '../execution-budget.js';

export interface EngineeringInput {
  worktreePath: string;
  repo: TargetRepoConfig;
  candidate: UpgradeCandidate;
  migrationPlan: MigrationPlan;
  baseRef: string;
  baseline: BaselineExperiment;
  probeManifest?: Extract<BehavioralProbeResult, { status: 'passed' }>['probeManifest'];
  maxRetries: number;
  /** Bind terminal results to the entire checkout for an outer workflow. */
  bindTerminalCheckout?: boolean;
  executor?: TirionExecutor;
  transportSleep?: (ms: number) => Promise<void>;
  /** Name of the enabled, required binding in the operator's Tirion profile. */
  sonarServerName?: string;
  timeoutMs?: number;
  credentialValues?: readonly string[];
  /** Additional redaction for credentials held by the workflow runtime. */
  redactEvidence?: (text: string) => string;
}

export interface RetryAdvice {
  rootCauseCategory: string;
  recommendation: 'RETRY_WITH_HINT' | 'DEFER_UPGRADE' | 'ESCALATE_HUMAN';
  conciseReason: string;
  actionableHint?: string;
}

export interface MigrationEngineeringInput extends EngineeringInput {
  diagnoseRetry?: (attempt: number, raw: StageExperimentResult, repaired: StageExperimentResult, codes: readonly string[]) => Promise<RetryAdvice>;
  installer?: Installer;
  /** Revalidate the independently stored archive immediately before rollback. */
  verifyRecoveryArchive?: () => Promise<void>;
  /** Trusted supervisor evidence, not a launcher PID check or a setting from the target repository. */
  confirmWriterTreeStopped?: (ownerPid: number, childPid: number) => Promise<boolean>;
  recreateInterruptedCheckout?: (restore: (cwd: string) => Promise<void>, consumeRecovery: () => Promise<void>) => Promise<void>;
}
export interface SonarGateRepairInput extends EngineeringInput {
  /** Exact Draft PR head on which the caller observed the failing gate. */
  draftHead: string;
  attemptsUsed: number;
  /** Forwarded from the verified Stage B checkpoint, when Stage B produced a lockfile. */
  requiredLockfile?: NpmLockfile | undefined;
  conditions: readonly SonarFailingCondition[];
  issues: readonly SonarIssue[];
}

export type EngineerStatus = 'CLEAN_UPGRADE' | 'INSTALL_FAIL' | 'REPAIRED' | 'REPAIR_FAILED' | 'SONAR_REPAIRED'
  | 'SONAR_REPAIR_FAILED' | 'CHEAT_ABORT' | 'INVALID_INPUT' | 'SETUP_FAILED' | 'CHECKPOINT_FAILED' | 'RECOVERY_REQUIRED'
  | 'DEFERRED_UNEXPLAINED_OUTPUT' | 'REPAIR_SETUP_ISOLATED' | 'REPAIR_QUARANTINED';
type FailureReason = 'BUDGET_EXHAUSTED' | 'RAW_AUDIT_FAILED' | 'EXECUTION_SETUP' | 'WORKTREE_SETUP'
  | 'CHECKPOINT_UNAVAILABLE' | 'MUTATION_UNCERTAIN' | 'INVALID_HANDOFF';

export interface EngineeringResult {
  status: EngineerStatus;
  attempts: number;
  candidateTestCount?: number | null | undefined;
  checkoutBinding?: string;
  recoveredRegressionAttempts?: number[];
  stageBResult?: StageExperimentResult | undefined;
  stageCResult?: StageExperimentResult | undefined;
  antiCheatReport?: AntiCheatReport | undefined;
  lastStageCResult?: StageExperimentResult | undefined;
  lastAntiCheatReport?: AntiCheatReport | undefined;
  failureReason?: FailureReason | undefined;
  /** Sonar repair verifies only local behavior. The exact PR head needs fresh cloud analysis. */
  cloudGateVerified?: false;
  diagnostics?: EngineeringDiagnostics;
  unchangedSetupDependencies?: string;
}

export interface EngineerObservation {
  /** Existing-suite count observed in the same verification run, when available. */
  candidateTestCount?: number | null;
  checkoutBinding?: string;
  status: EngineerStatus | 'CONTINUE';
  durationMs: number;
  stage?: StageExperimentResult | undefined;
  audit?: AntiCheatReport | undefined;
  invoked?: boolean;
  diagnostics?: StageDiagnostics | undefined;
  repairDiagnostics?: RepairDiagnostics | undefined;
  /** Only a completed journal step may promote this to an isolated failure. */
  unchangedSetupDependencies?: string | undefined;
  lockfile?: NpmLockfile | undefined;
  failureReason?: FailureReason | undefined;
}
export type EngineerPhase = 'stage-b' | 'regression' | 'sonar';
export type EngineerStep = (phase: EngineerPhase, attempt: number,
  execute: (onSpawn?: NonNullable<import('../engine/process-runner.js').ProcessOptions['onSpawn']>,
    beforeVerification?: (editVerified?: boolean) => Promise<void>, beforeSpawn?: () => Promise<void>, resumeVerification?: boolean) => Promise<EngineerObservation>) => Promise<EngineerObservation>;

export class EngineerCheckpointError extends Error {
  constructor(readonly recoveryRequired = false) { super('Engineering progress could not be safely restored'); }
}

export function validateEngineerInput(input: EngineeringInput, sonar?: SonarGateRepairInput) {
  const repo = parseTargetRepoConfig(input.repo, 'TargetRepoConfig');
  const candidate = parseUpgradeCandidate(input.candidate, 'UpgradeCandidate');
  const plan = parseMigrationPlan(input.migrationPlan);
  const probe = input.probeManifest && parseProbeManifest(input.probeManifest, 'ProbeManifest');
  const redactEnv = repairRedactor(process.env, input.credentialValues);
  const redact = (text: string) => redactEnv(input.redactEvidence?.(text) ?? text);
  const identity = JSON.stringify([candidate, input.baseRef, sonar?.draftHead]);
  if (repo.id !== candidate.repoId || plan.idempotencyKey !== candidate.idempotencyKey || plan.shouldDefer
    || !isPackageName(candidate.packageName) || !upgradeDifference(candidate.currentVersion, candidate.targetVersion)
    || !isCommit(input.baseRef) || redact(identity) !== identity || !validBudget(input.maxRetries)) throw new Error();
  validateBaseline(input.baseline, repo, redact);
  validateProbeHandoff(candidate, input.baseline.probeCommandArgs, probe, redact);
  if (sonar) validateSonarHandoff(sonar);
  return { repo, candidate, plan, probe, redact };
}

function validateBaseline(baseline: BaselineExperiment, repo: TargetRepoConfig, redact: Context['redact']): void {
  const original = parseStageExperimentResult(baseline.result);
  if (original.stage !== 'ORIGINAL' || original.classification !== 'BASELINE_PASS' || !original.existingTestsPassed
    || (baseline.probeCommandArgs && !original.probeTestsPassed) || baseline.testCommand !== repo.testCommand || baselineExecutionIncomplete(baseline)
    || typeof baseline.normalizedOutput !== 'string' || redact(repo.testCommand) !== repo.testCommand) throw new Error();
}

function validateProbeHandoff(candidate: UpgradeCandidate, argv: BaselineExperiment['probeCommandArgs'],
  probe: EngineeringInput['probeManifest'], redact: Context['redact']): void {
  if (!probe && !argv) return;
  if (!probe || !Array.isArray(argv) || probe.idempotencyKey !== candidate.idempotencyKey
    || !probe.probeFilePath.startsWith('.nightshift/probes/') || !isSafeRelativePath(probe.probeFilePath)
    || argv.at(-1) !== probe.probeFilePath || !argv.every((arg) => typeof arg === 'string' && redact(arg) === arg)) throw new Error();
}

function validateSonarHandoff(sonar: SonarGateRepairInput): void {
  if (!isCommit(sonar.draftHead) || !validBudget(sonar.attemptsUsed) || sonar.attemptsUsed > sonar.maxRetries
    || !Array.isArray(sonar.conditions) || !Array.isArray(sonar.issues)) throw new Error();
}

function validBudget(count: number): boolean {
  return Number.isInteger(count) && count >= 0 && count <= MAX_RETRIES;
}

interface Context extends AuditContext {
  input: EngineeringInput;
  repo: TargetRepoConfig;
  plan: MigrationPlan;
  baseline: BaselineExperiment;
  redact: (text: string) => string;
}

function storedSuite(text: string): string {
  const start = '[existing tests: stdout]\n';
  if (!text.startsWith(start)) return '';
  const end = text.indexOf('\n[probe: stdout]\n');
  return text.slice(start.length, end === -1 ? undefined : end);
}

async function prepare(input: EngineeringInput, validated: ReturnType<typeof validateEngineerInput>, draftHead?: string): Promise<Context> {
  const { repo, candidate, probe, plan, redact } = validated;
  const worktree = await authorizeWorktree(input.worktreePath, repo, input.baseRef, draftHead);
  const originalNormalize = input.baseline.normalizeEvidence ?? analystEvidenceNormalizer(redact);
  const normalize: NonNullable<BaselineExperiment['normalizeEvidence']> = (text, root) => redact(originalNormalize(redact(text), root));
  const evidence = readStageAOutput(input.baseline, worktree.cwd, normalize);
  // Preserve the original comparison policy for directly captured baselines without an analyst normalizer.
  const baseline: BaselineExperiment = evidence ? { ...input.baseline, normalizedOutput: evidence.normalizedOutput, normalizeEvidence: normalize }
    : { ...input.baseline, normalizedOutput: redact(input.baseline.normalizedOutput), normalizeEvidence: input.baseline.normalizeEvidence
      ? normalize : (text, root) => normalizeLegacy(text, root, redact) };
  const tracked = new Set((await engineerGit(worktree.cwd, 'ls-tree', '-r', '--name-only', '-z', worktree.pinned)).split('\0'));
  const configuredVerificationFiles = new Set(parseTestCommand(repo.testCommand).map(path => path.replace(/^\.\//, '')).filter(path => tracked.has(path)));
  // Tirion may repair application code only. Test, fixture and control files are never repair targets.
  const allowedRepairFiles = new Set(plan.affectedFiles.filter(path => isSafeRelativePath(path) && tracked.has(path)
    && !isVerificationPath(path) && !configuredVerificationFiles.has(path)));
  return { ...worktree, candidate, probe, repo, plan, redact, input, baseline, allowedRepairFiles, configuredVerificationFiles,
    baselineCount: evidence ? suiteCount(evidence) : baseline.existingTestCount ?? extractExecutedTestCount(storedSuite(baseline.normalizedOutput)) };
}

function normalizeLegacy(text: string, root: string, redact: Context['redact']): string {
  return normalizeOutput(redact(text), root);
}

function safeStage(stage: StageExperimentResult, context: Context): StageExperimentResult {
  return { ...stage, normalizedDiffSummary: context.redact(stage.normalizedDiffSummary).slice(0, 4000) };
}

function clean(stage: UpgradeStageResult, locked: boolean): boolean {
  return stage.classification === 'CLEAN_UPGRADE' && stage.existingTestsPassed && (!locked || stage.probeTestsPassed);
}

function suiteCount(evidence?: { suiteStdout?: string | undefined; suiteStderr?: string | undefined }): number | null {
  return extractExecutedTestCount(evidence?.suiteStdout ?? '') ?? extractExecutedTestCount(evidence?.suiteStderr ?? '');
}

function countFrom(stage: UpgradeStageResult): number | null {
  return suiteCount(readUpgradeEvidence(stage));
}

function rawStatus(stage: UpgradeStageResult, report: AntiCheatReport, maxRetries: number, locked: boolean): EngineerObservation['status'] {
  if (fatalReport(report)) return 'CHEAT_ABORT';
  if (readUpgradeEvidence(stage)?.executionIncomplete) return 'SETUP_FAILED';
  if (stage.classification === 'INSTALL_FAIL') return 'INSTALL_FAIL';
  if (!report.passed) return 'REPAIR_FAILED';
  if (stage.classification === 'UNEXPLAINED_SUITE_OUTPUT') return 'DEFERRED_UNEXPLAINED_OUTPUT';
  if (clean(stage, locked)) return 'CLEAN_UPGRADE';
  return maxRetries ? 'CONTINUE' : 'REPAIR_FAILED';
}

async function rawUpgrade(context: Context, installer: Installer | undefined,
  collect: (text: string) => void, contain: boolean | import('../engine/stage-command.js').VerificationProcess): Promise<EngineerObservation> {
  const started = performance.now();
  const observation = (status: EngineerObservation['status'], extra: Partial<EngineerObservation> = {}): EngineerObservation =>
    ({ status, durationMs: performance.now() - started, ...extra });
  const { cwd, repo, pinned, baseline, candidate, probe, input } = context;
  if (!await probeIntact(cwd, probe)) return observation('CHEAT_ABORT', { audit: badProbe() });
  try { await assertInitialCheckout(cwd, pinned, probe); }
  catch { return observation('SETUP_FAILED', { failureReason: 'WORKTREE_SETUP' }); }
  const boundary = verificationBoundary(context);
  let rejectedPreflight: AntiCheatReport | undefined;
  const stage = await runStageB(cwd, repo, candidate, baseline, baseline.probeCommandArgs, installer, async () => {
    context.requiredLockfile = await effectiveLockfile(cwd);
    const preflight = await auditUpgrade(context, true);
    if (!preflight.passed) { rejectedPreflight = preflight; return false; }
    await boundary.pin();
    return true;
  }, boundary.check, contain);
  const report = await auditUpgrade(context, true, stage.existingTestsPassed ? countFrom(stage) : undefined);
  if (rejectedPreflight) {
    report.passed = false;
    report.violations.unshift(...rejectedPreflight.violations.filter(({ code }) => !report.violations.some((item) => item.code === code)));
  }
  await boundary.finish(report);
  const status = rawStatus(stage, report, input.maxRetries, !!probe);
  collect(context.redact(readUpgradeEvidence(stage)?.normalizedOutput ?? '').slice(0, 2000));
  const failureReason = status === 'SETUP_FAILED' ? 'EXECUTION_SETUP'
    : status === 'REPAIR_FAILED' ? report.passed ? 'BUDGET_EXHAUSTED' : 'RAW_AUDIT_FAILED' : undefined;
  return { ...observation(status, { stage: stage.classification === 'UNEXPLAINED_SUITE_OUTPUT' ? undefined : safeStage(stage, context),
    diagnostics: readUpgradeEvidence(stage)?.diagnostics, audit: report, failureReason, lockfile: context.requiredLockfile }),
    ...(status === 'CLEAN_UPGRADE' ? { candidateTestCount: countFrom(stage) } : {}) };
}

function badProbe(): AntiCheatReport {
  const report: AntiCheatReport = { passed: false, checkedFiles: [], violations: [] };
  reject(report, 'PROBE_HASH_MISMATCH', 'Locked probe could not be verified');
  return report;
}

function verificationBoundary({ cwd, probe }: Context) {
  let expected: string | undefined;
  let changed = false;
  const check = async () => {
    if (!expected || changed) return !changed;
    try { changed = expected !== await checkoutFingerprint(cwd, probe); }
    catch { changed = true; }
    return !changed;
  };
  return {
    pin: async () => { expected = await checkoutFingerprint(cwd, probe); },
    check,
    finish: async (report: AntiCheatReport) => {
      if (!fatalReport(report) && !await check()) {
        reject(report, 'FORBIDDEN_PATH_MODIFIED', 'Publishable files changed while verification was running');
      }
    },
  };
}

async function invokeRepair(context: Context, prompt: string, onInvoke: () => void, onSpawn?: (pid: number) => Promise<void>,
  beforeSpawn?: () => Promise<void>) {
  const { input, cwd, probe } = context;
  const before = await auditUpgrade(context);
  if (fatalReport(before)) return { audit: before, invoked: false };
  const fingerprint = await checkoutFingerprint(cwd, probe);
  const dependencies = await installedDependencyFingerprint(cwd);
  const unchanged = async () => dependencies !== undefined && await checkoutFingerprint(cwd, probe) === fingerprint &&
    await installedDependencyFingerprint(cwd) === dependencies;
  const sleep = input.transportSleep ?? delay;
  onInvoke();
  let transportAttempts = 0;
  for (const pause of [5000, 15000, undefined]) {
    await beforeSpawn?.();
    transportAttempts++;
    let result: TirionRepairResult;
    try { result = await runTirionRepair({ ...input, worktreePath: cwd, prompt, ...(onSpawn ? { onSpawn } : {}) }); }
    catch (error) {
      if (!(error instanceof ProcessTerminationUnconfirmed)) throw error;
      const repairDiagnostics: RepairDiagnostics = { exitCode: null, kind: 'unconfirmed', transportAttempts, boundary: 'repair-transport' };
      return { audit: before, invoked: true, uncertain: true, repairDiagnostics };
    }
    const repairDiagnostics: RepairDiagnostics = { exitCode: result.exitCode, kind: result.kind, transportAttempts,
      boundary: result.kind === 'launch-failed' ? 'repair-launch' : 'repair-transport',
      ...(result.transportFailure ? { transport: result.transportFailure } : {}) };
    const retryable = result.transportFailure !== 'permission-denied' &&
      (result.kind === 'native-timeout' || result.kind === 'signal' || result.exitCode === 75 || result.transportFailure === 'connection-lost');
    const transient = retryable && result.safeToReplay === true;
    const uncertain = result.kind === 'uncertain-exit' || (retryable && !transient);
    if (uncertain) return { audit: before, invoked: true, uncertain, repairDiagnostics };
    const audit = await auditUpgrade(context);
    if (result.transportFailure === 'permission-denied') {
      if (result.writerStopped && audit.passed && await unchanged() && await probeIntact(cwd, probe)) {
        return { result, audit, invoked: true, repairDiagnostics, unchangedSetupDependencies: dependencies };
      }
      const depsUnchanged = dependencies !== undefined && await installedDependencyFingerprint(cwd) === dependencies;
      if (result.writerStopped && !fatalReport(audit) && depsUnchanged && await probeIntact(cwd, probe)) {
        return { result, audit, invoked: true, repairDiagnostics, quarantinedMutation: true };
      }
      return { audit, invoked: true, uncertain: true, repairDiagnostics };
    }
    if (fatalReport(audit) || !transient) return { result, audit, invoked: true, repairDiagnostics };
    if (!await unchanged()) return { audit, invoked: true, uncertain: true, repairDiagnostics };
    if (pause === undefined) return { result, audit, invoked: true, exhausted: true, repairDiagnostics };
    await sleep(pause);
    if (!await unchanged()) return { audit, invoked: true, uncertain: true, repairDiagnostics };
  }
  throw new Error('Invalid transport retry state');
}

async function verifyAttempt(context: Context, prompt: string, success: EngineerStatus,
  exhausted: EngineerStatus, last: boolean, onInvoke: () => void, onSpawn?: NonNullable<import('../engine/process-runner.js').ProcessOptions['onSpawn']>,
  beforeVerification?: (editVerified?: boolean) => Promise<void>, beforeSpawn?: () => Promise<void>, resumeVerification = false): Promise<EngineerObservation> {
  const started = performance.now();
  let invoked = false;
  let repairDiagnostics: RepairDiagnostics | undefined;
  let diagnostics: StageDiagnostics | undefined;
  const finish = (status: EngineerObservation['status'], audit: AntiCheatReport,
    stage?: StageExperimentResult, failureReason?: FailureReason): EngineerObservation =>
    ({ status, audit, stage, failureReason, invoked, durationMs: performance.now() - started, repairDiagnostics, diagnostics });
  const retry = last ? exhausted : 'CONTINUE';
  const failure = last ? 'BUDGET_EXHAUSTED' : undefined;
  const { cwd, baseline, repo } = context;
  const execution = resumeVerification ? undefined : await invokeRepair(context, prompt, () => { invoked = true; onInvoke(); }, onSpawn, beforeSpawn);
  const process = execution?.result;
  const after = execution?.audit ?? await auditUpgrade(context);
  if (resumeVerification) { invoked = true; onInvoke(); }
  repairDiagnostics = execution?.repairDiagnostics;
  if (execution?.uncertain) return finish('RECOVERY_REQUIRED', after, undefined, 'MUTATION_UNCERTAIN');
  if (execution?.quarantinedMutation) return finish('REPAIR_QUARANTINED', after, undefined, 'EXECUTION_SETUP');
  if (fatalReport(after)) return finish('CHEAT_ABORT', after);
  if (!resumeVerification) {
    if (!process) return finish('RECOVERY_REQUIRED', after, undefined, 'MUTATION_UNCERTAIN');
    if (execution?.exhausted || process.transportFailure === 'permission-denied' || process.exitCode === null || process.exitCode === 2 || process.exitCode === 3 || process.exitCode === 75) {
      return { ...finish('SETUP_FAILED', after, undefined, 'EXECUTION_SETUP'), unchangedSetupDependencies: execution?.unchangedSetupDependencies };
    }
  }
  if (!after.passed) return finish(retry, after, undefined, failure);
  const boundary = verificationBoundary(context);
  await boundary.pin();
  const editVerified = resumeVerification || process?.exitCode === 0;
  await beforeVerification?.(editVerified);
  const contain = onSpawn ? { onSpawn, ...(beforeSpawn ? { beforeSpawn } : {}) } : Boolean(candidateBudget.getStore());
  const stage = await runStageC(cwd, repo, baseline, baseline.probeCommandArgs, boundary.check, contain);
  const candidateTestCount = countFrom(stage);
  const report = await auditUpgrade(context, false, candidateTestCount);
  await boundary.finish(report);
  diagnostics = readUpgradeEvidence(stage)?.diagnostics;
  if (repairDiagnostics) repairDiagnostics = { ...repairDiagnostics, boundary: 'repair-verification' };
  const safe = stage.classification === 'UNEXPLAINED_SUITE_OUTPUT' ? undefined : safeStage(stage, context);
  if (fatalReport(report)) return finish('CHEAT_ABORT', report, safe);
  if (readUpgradeEvidence(stage)?.executionIncomplete) return finish('SETUP_FAILED', report, safe, 'EXECUTION_SETUP');
  if (stage.classification === 'UNEXPLAINED_SUITE_OUTPUT' && report.passed) return finish('DEFERRED_UNEXPLAINED_OUTPUT', report);
  const locallyVerified = editVerified && clean(stage, !!context.probe) && report.passed;
  if (locallyVerified && (success !== 'SONAR_REPAIRED' || await hasRepairChanges(context))) return { ...finish(success, report, safe), candidateTestCount };
  return finish(retry, report, safe, failure);
}

function codes(report?: AntiCheatReport): AntiCheatViolationCode[] {
  return [...new Set(report?.violations.map(({ code }) => code))];
}

function failure(error: unknown, mutated: boolean): Pick<EngineeringResult, 'status' | 'failureReason'> {
  if (error instanceof EngineerCheckpointError) return error.recoveryRequired
    ? { status: 'RECOVERY_REQUIRED', failureReason: 'MUTATION_UNCERTAIN' }
    : { status: 'CHECKPOINT_FAILED', failureReason: 'CHECKPOINT_UNAVAILABLE' };
  return mutated ? { status: 'RECOVERY_REQUIRED', failureReason: 'MUTATION_UNCERTAIN' }
    : { status: 'SETUP_FAILED', failureReason: 'WORKTREE_SETUP' };
}

interface LoopOptions {
  phase: 'regression' | 'sonar';
  used: number;
  step: EngineerStep;
  prompt: (previous?: EngineerObservation, lastStage?: StageExperimentResult, advice?: RetryAdvice, attempt?: number) => string;
  diagnose?: (attempt: number, previous: EngineerObservation) => Promise<RetryAdvice | undefined>;
}

async function repairLoop(context: Context, { phase, used, step, prompt, diagnose }: LoopOptions): Promise<EngineeringResult> {
  const sonar = phase === 'sonar';
  const success = sonar ? 'SONAR_REPAIRED' : 'REPAIRED';
  const exhausted = sonar ? 'SONAR_REPAIR_FAILED' : 'REPAIR_FAILED';
  let previous: EngineerObservation | undefined;
  let lastStageCResult: StageExperimentResult | undefined;
  let attempts = 0;
  const repairs: RepairDiagnostics[] = [];
  let repairStage: StageDiagnostics | undefined;
  let bindingChecked = false;
  try {
    for (let number = used + 1; number <= context.input.maxRetries; number++) {
      let invoked = false;
      let observed: EngineerObservation | undefined;
      try {
        observed = await step(phase, number, async (onSpawn, beforeVerification, beforeSpawn, resumeVerification) => {
          if (sonar && number === used + 1) {
            const preflight = await auditUpgrade(context);
            if (fatalReport(preflight)) return { status: 'CHEAT_ABORT', audit: preflight, durationMs: 0 };
            if (preflight.violations.some(({ code }) => code === 'TARGET_DEPENDENCY_REVERTED')) {
              return { status: 'SETUP_FAILED', audit: preflight, failureReason: 'WORKTREE_SETUP', durationMs: 0 };
            }
            try { await assertInitialCheckout(context.cwd, context.head, context.probe); }
            catch { return { status: 'SETUP_FAILED', failureReason: 'WORKTREE_SETUP', durationMs: 0 }; }
          }
          if (!resumeVerification && !bindingChecked && !context.input.executor) {
            if (!await hasTirionSonarBinding(context.cwd, context.input.sonarServerName)) {
              return { status: 'SETUP_FAILED', failureReason: 'EXECUTION_SETUP', durationMs: 0,
                repairDiagnostics: { exitCode: null, kind: 'launch-failed', transportAttempts: 0, boundary: 'repair-launch' } };
            }
            bindingChecked = true;
          }
          const advice = previous ? await diagnose?.(number - 1, previous) : undefined;
          if (advice && advice.recommendation !== 'RETRY_WITH_HINT') {
            return { status: exhausted, stage: previous?.stage, audit: previous?.audit, durationMs: 0 };
          }
          return verifyAttempt(context, prompt(previous, lastStageCResult, advice, number), success, exhausted, number === context.input.maxRetries,
            () => { invoked = true; }, onSpawn, beforeVerification, beforeSpawn, resumeVerification);
        });
      } finally {
        if (invoked || observed?.invoked) attempts++;
      }
      previous = observed;
      if (previous.repairDiagnostics) repairs.push(previous.repairDiagnostics);
      repairStage = previous.diagnostics ?? repairStage;
      lastStageCResult = previous.stage ?? lastStageCResult;
      if (previous.status !== 'CONTINUE') return { status: previous.status, attempts, stageCResult: previous.stage,
        lastStageCResult, antiCheatReport: previous.audit, lastAntiCheatReport: previous.audit, failureReason: previous.failureReason,
        diagnostics: { repairs, ...(repairStage ? { repaired: repairStage } : {}), ...(sonar ? { sonarRepair: true } : {}) },
        ...(previous.unchangedSetupDependencies ? { unchangedSetupDependencies: previous.unchangedSetupDependencies } : {}),
        candidateTestCount: previous.candidateTestCount, ...(previous.checkoutBinding ? { checkoutBinding: previous.checkoutBinding } : {}) };
    }
  } catch (error) {
    return { ...failure(error, attempts > 0), attempts, lastStageCResult, lastAntiCheatReport: previous?.audit,
      diagnostics: { repairs, ...(repairStage ? { repaired: repairStage } : {}), ...(sonar ? { sonarRepair: true } : {}) } };
  }
  return { status: exhausted, attempts, lastStageCResult, lastAntiCheatReport: previous?.audit, failureReason: 'BUDGET_EXHAUSTED' };
}

const immediate: EngineerStep = async (_phase, _attempt, execute) => execute();

export async function runMigrationEngineering(input: MigrationEngineeringInput, step: EngineerStep = immediate): Promise<EngineeringResult> {
  let validated: ReturnType<typeof validateEngineerInput>;
  try { validated = validateEngineerInput(input); }
  catch { return { status: 'INVALID_INPUT', attempts: 0, failureReason: 'INVALID_HANDOFF' }; }
  let mutated = false;
  try {
    const context = await prepare(input, validated);
    let diagnostics = '';
    const raw = await step('stage-b', 0, (onSpawn, beforeVerification, beforeSpawn) => {
      mutated = true;
      const install: Installer = async path => {
        const result = await (input.installer ?? installRawDependencies)(path, onSpawn);
        await beforeVerification?.();
        return result;
      };
      return rawUpgrade(context, install, text => { diagnostics = text; },
        onSpawn ? { onSpawn, ...(beforeSpawn ? { beforeSpawn } : {}) } : Boolean(candidateBudget.getStore()));
    });
    const stageBResult = raw.stage;
    const evidence = { baselineCount: context.baselineCount ?? null, ...(raw.diagnostics ? { raw: raw.diagnostics } : {}) };
    if (raw.status !== 'CONTINUE') return { status: raw.status, attempts: 0, stageBResult, diagnostics: evidence,
      antiCheatReport: raw.audit, lastAntiCheatReport: raw.audit, failureReason: raw.failureReason, candidateTestCount: raw.candidateTestCount,
      ...(raw.checkoutBinding ? { checkoutBinding: raw.checkoutBinding } : {}) };
    if (!stageBResult) throw new EngineerCheckpointError();
    context.requiredLockfile = raw.lockfile;
    const repaired = await repairLoop(context, { phase: 'regression', used: 0, step,
      diagnose: async (attempt, previous) => previous.stage ? input.diagnoseRetry?.(attempt, stageBResult, previous.stage, codes(previous.audit)) : undefined,
      prompt: (prior, lastStage, advice, attempt) => buildRegressionRepairPrompt({
      advice, attempt, expectedBehavior: context.baseline.result.normalizedDiffSummary,
      candidate: context.candidate, plan: { breakingChanges: context.plan.breakingChanges.slice(0, 12).map(context.redact),
        affectedFiles: [...context.allowedRepairFiles ?? []].slice(0, 20).map(context.redact) }, stageB: stageBResult,
      diagnostics, priorDiagnostics: lastStage?.normalizedDiffSummary ?? '', violationCodes: codes(prior?.audit), redactEvidence: context.redact,
    }) });
    return { ...repaired, diagnostics: { ...evidence, ...repaired.diagnostics }, stageBResult, lastAntiCheatReport: repaired.lastAntiCheatReport ?? raw.audit };
  } catch (error) { return { ...failure(error, mutated), attempts: 0 }; }
}

export async function runSonarGateRepairLoop(input: SonarGateRepairInput, step: EngineerStep = immediate): Promise<EngineeringResult> {
  let validated: ReturnType<typeof validateEngineerInput>;
  try { validated = validateEngineerInput(input, input); }
  catch { return { status: 'INVALID_INPUT', attempts: 0, failureReason: 'INVALID_HANDOFF', cloudGateVerified: false }; }
  try {
    const context = await prepare(input, validated, input.draftHead);
    context.requiredLockfile = input.requiredLockfile;
    if (!await probeIntact(context.cwd, context.probe)) return { status: 'CHEAT_ABORT', attempts: 0, antiCheatReport: badProbe(), cloudGateVerified: false };
    const repaired = await repairLoop(context, { phase: 'sonar', used: input.attemptsUsed, step, prompt: (_prior, _stage, _advice, attempt) => buildSonarRepairPrompt({ ...input, analysisHead: input.draftHead, attempt, redactEvidence: context.redact }) });
    return { ...repaired, cloudGateVerified: false };
  } catch (error) { return { ...failure(error, false), attempts: 0, cloudGateVerified: false }; }
}
