import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { stripVTControlCharacters } from 'node:util';
import { parseStageExperimentResult } from '../contracts/schemas.js';
import type { StageExperimentResult, TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { isMochaProbeCommand, isMochaProbeLauncher, mochaProbePassed, stableMochaProbeOutput } from './mocha-probe.js';
import { computeNormalizedDiff, normalizeOutput, normalizeSuiteTiming } from './normalizer.js';
import { extractExecutedTestCount } from './test-count.js';
import type { StageDiagnostics, ProbeSkipReason } from './verification-diagnostics.js';
import type { ProcessResult } from './process-runner.js';
import { ProcessTerminationUnconfirmed } from './process-tree.js';
import { applyRawUpgrade, hasBuildScript } from './raw-upgrade.js';
import type { Installer } from './raw-upgrade.js';
import { parseTestCommand, passed, runStageCommand, UnsupportedNpmContext } from './stage-command.js';
import type { CommandArgs } from './stage-command.js';

export { applyRawUpgrade, parseTestCommand };

export interface BaselineExperiment {
  result: StageExperimentResult;
  normalizedOutput: string;
  testCommand: string;
  existingTestCount?: number | null;
  suiteComparison?: { exact: string; stable: string };
  probeSkipReason?: ProbeSkipReason;
  probeCaseNames?: readonly string[];
  probeCommandArgs?: CommandArgs;
  /** Required named cases for an isolated Mocha probe, derived from the locked manifest on restore. */
  probeTestCaseNames?: readonly string[];
  /** Use the same raw-output policy for this baseline and subsequent comparisons. */
  normalizeEvidence?: (output: string, worktreePath: string) => string;
  /** Optional model-facing normalization, held only with the in-process observation. */
  normalizeDiagnosticEvidence?: (output: string, worktreePath: string) => string;
}

// Retain raw observations only during the in-process verification, not in the experiment artifact.
const baselineChecks = new WeakMap<BaselineExperiment, readonly ProcessResult[]>();

export function baselineExecutionIncomplete(experiment: BaselineExperiment): boolean {
  return baselineChecks.get(experiment)?.some((check) => check.timedOut || check.exitCode === null) ?? false;
}

export function readStageAOutput(experiment: BaselineExperiment, cwd: string, normalize: NonNullable<BaselineExperiment['normalizeEvidence']>) {
  const [existing, probe] = baselineChecks.get(experiment) ?? [];
  if (!existing) return undefined;
  const normalizedProbe = probe ? normalizedProbeCapture(probe, cwd, experiment.probeCommandArgs, normalize) : '';
  const normalizedSuite = normalizedCapture('existing tests', existing, cwd, normalize);
  return { suiteComparison: suiteComparison(existing), suiteStdout: existing.stdout, suiteStderr: existing.stderr, probeStdout: probe?.stdout ?? '', normalizedProbe,
    normalizedOutput: probe ? `${normalizedSuite}\n${normalizedProbe}` : normalizedSuite };
}

interface UpgradeEvidence {
  suiteStdout?: string | undefined;
  suiteStderr?: string | undefined;
  normalizedOutput: string;
  executionIncomplete: boolean;
  diagnostics: StageDiagnostics;
}

// An inconclusive comparison has no frozen StageExperimentResult classification.
export type UpgradeStageResult = StageExperimentResult |
  (Omit<StageExperimentResult, 'classification'> & { classification: 'UNEXPLAINED_SUITE_OUTPUT' });
const upgradeEvidence = new WeakMap<UpgradeStageResult, UpgradeEvidence>();

/** In-memory observations only; not part of the stage artifact or workflow checkpoint. */
export function readUpgradeEvidence(result: UpgradeStageResult): Readonly<UpgradeEvidence> | undefined {
  return upgradeEvidence.get(result);
}

type UpgradeStage = Exclude<StageExperimentResult['stage'], 'ORIGINAL'>;
type Classification = StageExperimentResult['classification'];
interface TestEvidence {
  checks: ProcessResult[];
  existingTestsPassed: boolean;
  probeTestsPassed: boolean;
  normalizedOutput: string;
  normalizedSuite: string;
  normalizedProbe?: string;
  boundaryChanged?: boolean;
}

type VerifyBoundary = () => Promise<boolean>;
type Containment = boolean | import('./stage-command.js').VerificationProcess;

const compileError = /\b(?:error TS\d+|failed to compile|compilation failed|transform failed|build failed with \d+ errors?)\b/i;
const runtimeError = /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED|uncaught exception|unhandled rejection|fatal error|cannot (?:find|resolve) (?:module|package))\b/i;
const incompleteMochaProbe = /\bMocha did not load the locked probe\b/i;
const compileErrorPrefix = /^(?:SyntaxError|TransformError|TSError):/i;
const runtimeErrorPrefix = /^(?:TypeError|ReferenceError|RangeError):/i;

function matchesDiagnostic(text: string, inline: RegExp, prefix: RegExp): boolean {
  return inline.test(text) || text.split('\n').some((line) => prefix.test(line.trimStart()));
}

async function capture(cwd: string, argv: CommandArgs, contain: Containment = false): Promise<ProcessResult> {
  const start = performance.now();
  try {
    return await runStageCommand(cwd, argv, undefined, contain);
  } catch (error) {
    if (error instanceof ProcessTerminationUnconfirmed) throw error;
    return { stdout: '', stderr: error instanceof UnsupportedNpmContext ? error.message : 'Unable to launch command',
      exitCode: null, timedOut: false, durationMs: performance.now() - start };
  }
}

function normalizedCapture(label: string, result: ProcessResult, cwd: string,
  normalize: NonNullable<BaselineExperiment['normalizeEvidence']> = normalizeOutput): string {
  return normalize(`[${label}: stdout]\n${result.stdout}\n[${label}: stderr]\n${result.stderr}`, cwd);
}

function normalizedProbeCapture(result: ProcessResult, cwd: string, probe: CommandArgs | undefined,
  normalize?: BaselineExperiment['normalizeEvidence']): string {
  const observed = isMochaProbeCommand(probe) ? { ...result, stdout: stableMochaProbeOutput(result.stdout, cwd) } : result;
  return normalizedCapture('probe', observed, cwd, normalize);
}

const warningHeader = /^(\(node:[1-9]\d*\)) (\[DEP\d{4}\] DeprecationWarning|Warning): .+$/;

function stableSuiteStderr(stderr: string): string | readonly ['node-warning', string] {
  // Only one warning with Node's matching trace hint is identifiable from text.
  // Additional lines could be application output or warning continuations.
  const lines = stderr.split('\n');
  if (lines.length !== 3 || lines[2] !== '') return stderr;
  const first = warningHeader.exec(lines[0] ?? '');
  if (!first?.[1]) return stderr;
  const trace = first[2] === 'Warning' ? 'warnings' : 'deprecation';
  if (lines[1] !== `(Use \`node --trace-${trace} ...\` to show where the warning was created)`) return stderr;
  return ['node-warning', stderr.slice(first[1].length)];
}

function suiteComparison(result: ProcessResult, legacy = false): NonNullable<BaselineExperiment['suiteComparison']> {
  const text = (value: string) => stripVTControlCharacters(value).replaceAll('\r\n', '\n');
  const stderr = text(result.stderr);
  const hash = (stdout: string, errors: ReturnType<typeof stableSuiteStderr>) =>
    createHash('sha256').update(JSON.stringify([stdout, errors])).digest('hex');
  const stableStderr = legacy ? stderr : stableSuiteStderr(stderr);
  return { exact: hash(text(result.stdout), stderr), stable: hash(normalizeSuiteTiming(result.stdout), stableStderr) };
}

function probeReportedCases(output: string, path: string, names: readonly string[]): boolean {
  const reported = new Set(stripVTControlCharacters(output).split('\n').flatMap(line => {
    const name = /^ok \d+ - (.+)$/.exec(line.trim())?.[1];
    return name && !/ # (?:SKIP|TODO)\b/i.test(name) && !name.replaceAll('\\', '/').endsWith(path) ? [name] : [];
  }));
  return names.every(name => reported.has(name));
}

async function testEvidence(cwd: string, tests: CommandArgs, probe?: CommandArgs, normalize?: BaselineExperiment['normalizeEvidence'],
  verifyBoundary?: VerifyBoundary, probeTestCaseNames?: readonly string[], contain: Containment = false): Promise<TestEvidence> {
  const existing = await capture(cwd, tests, contain);
  const normalized = normalizedCapture('existing tests', existing, cwd, normalize);
  if (!probe) {
    return { checks: [existing], existingTestsPassed: passed(existing), probeTestsPassed: false, normalizedSuite: normalized, normalizedOutput: normalized };
  }
  if (verifyBoundary && !await verifyBoundary()) {
    return { checks: [existing], existingTestsPassed: passed(existing), probeTestsPassed: false,
      normalizedSuite: normalized, normalizedOutput: normalized, boundaryChanged: true };
  }
  const observed = await capture(cwd, probe, contain);
  const normalizedProbe = normalizedProbeCapture(observed, cwd, probe, normalize);
  const path = probe.at(-1) ?? '';
  const ran = isMochaProbeCommand(probe) ? isMochaProbeLauncher(probe) && mochaProbePassed(observed.stdout, cwd, path, probeTestCaseNames ?? [])
    : !probeTestCaseNames?.length ? true : probe.includes('--test') ? probeReportedCases(observed.stdout, path, probeTestCaseNames)
    : (extractExecutedTestCount(observed.stdout) ?? extractExecutedTestCount(observed.stderr) ?? 0) > 0;
  return { checks: [existing, observed], existingTestsPassed: passed(existing), probeTestsPassed: passed(observed) && ran,
    normalizedSuite: normalized, normalizedProbe, normalizedOutput: `${normalized}\n${normalizedProbe}` };
}

function result(stage: StageExperimentResult['stage'], classification: Classification, start: number, summary: string,
  existingTestsPassed = false, probeTestsPassed = false): StageExperimentResult {
  return parseStageExperimentResult({ stage, classification, existingTestsPassed, probeTestsPassed,
    normalizedDiffSummary: summary, durationMs: performance.now() - start });
}

export async function runStageA(worktreePath: string, repo: TargetRepoConfig, probeCommandArgs?: CommandArgs,
  probeTestCaseNames?: readonly string[]): Promise<BaselineExperiment> {
  const start = performance.now();
  const probe: CommandArgs | undefined = probeCommandArgs && [...probeCommandArgs];
  const names = probeTestCaseNames && [...probeTestCaseNames];
  const evidence = await testEvidence(worktreePath, parseTestCommand(repo.testCommand), probe, undefined, undefined, names);
  const success = evidence.existingTestsPassed && (!probe || evidence.probeTestsPassed);
  const experiment: BaselineExperiment = {
    result: result('ORIGINAL', success ? 'BASELINE_PASS' : 'BASELINE_FAIL', start, 'Baseline captured',
      evidence.existingTestsPassed, evidence.probeTestsPassed),
    normalizedOutput: evidence.normalizedOutput, testCommand: repo.testCommand,
    ...(evidence.checks[0] ? { suiteComparison: suiteComparison(evidence.checks[0]) } : {}),
    ...(probe ? { probeCommandArgs: probe } : {}),
    ...(names ? { probeTestCaseNames: names } : {}),
  };
  baselineChecks.set(experiment, evidence.checks);
  return experiment;
}

function requireBaseline(repo: TargetRepoConfig, baseline: BaselineExperiment, probe?: CommandArgs): CommandArgs | undefined {
  if (baseline.result.stage !== 'ORIGINAL' || baseline.result.classification !== 'BASELINE_PASS'
    || !baseline.result.existingTestsPassed || (baseline.probeCommandArgs && !baseline.result.probeTestsPassed)) throw new Error('A passing Stage A baseline is required');
  if (baseline.testCommand !== repo.testCommand || (probe && JSON.stringify(probe) !== JSON.stringify(baseline.probeCommandArgs))) {
    throw new Error('Experiment must use the same test and probe commands as Stage A');
  }
  return baseline.probeCommandArgs;
}

function compareOutput(baseline: BaselineExperiment, evidence: TestEvidence) {
  const original = baseline.normalizedOutput;
  const split = /^[a-f0-9]{64}\n[a-f0-9]{64}$/.test(original) ? 64 : original.indexOf('\n[probe: stdout]\n');
  const suite = baseline.probeCommandArgs && split >= 0 ? original.slice(0, split) : original;
  const probe = baseline.probeCommandArgs && split >= 0 ? original.slice(split + 1) : undefined;
  const check = evidence.checks[0];
  const observed = check && suiteComparison(check);
  const prior = baseline.suiteComparison;
  // Older checkpoints hashed stderr with the PID. Keep their timing-only matches;
  // a changed PID cannot be recovered from the saved digest alone.
  const suiteOutput: StageDiagnostics['suiteOutput'] = check && observed && prior
    ? observed.exact === prior.exact ? 'same'
      : observed.stable === prior.stable || suiteComparison(check, true).stable === prior.stable ? 'runner-noise' : 'changed'
    : (baseline.probeCommandArgs && split < 0 ? original === evidence.normalizedOutput : suite === evidence.normalizedSuite) ? 'same' : 'changed';
  const probeOutput: StageDiagnostics['probeOutput'] = probe !== undefined && evidence.probeTestsPassed
    ? probe === evidence.normalizedProbe ? 'same' : 'changed' : 'not-compared';
  return { suiteOutput, probeOutput };
}

function classify(evidence: TestEvidence, comparison: ReturnType<typeof compareOutput>):
  { classification: UpgradeStageResult['classification']; category: StageDiagnostics['category'] } {
  const failed = evidence.checks.filter((check) => !passed(check));
  const output = failed.map((check) => stripVTControlCharacters(`${check.stderr}\n${check.stdout}`));
  if (failed.some(check => check.timedOut || check.exitCode === null || check.signal)) return { classification: 'RUNTIME_CRASH', category: 'EXECUTION_INCOMPLETE' };
  const probeOutput = evidence.checks[1]
    ? stripVTControlCharacters(`${evidence.checks[1].stderr}\n${evidence.checks[1].stdout}`) : '';
  if (evidence.checks[1] && incompleteMochaProbe.test(probeOutput)) {
    return { classification: 'RUNTIME_CRASH', category: 'EXECUTION_INCOMPLETE' };
  }
  if (output.some(text => matchesDiagnostic(text, compileError, compileErrorPrefix))) return { classification: 'COMPILE_FAIL', category: 'COMPILE_FAILURE' };
  if (output.some(text => matchesDiagnostic(text, runtimeError, runtimeErrorPrefix))) return { classification: 'RUNTIME_CRASH', category: 'RUNTIME_FAILURE' };
  if (!evidence.existingTestsPassed) return { classification: 'BEHAVIORAL_REGRESSION', category: 'SUITE_FAILED' };
  if (evidence.checks[1] && !evidence.probeTestsPassed) return passed(evidence.checks[1])
    ? { classification: 'RUNTIME_CRASH', category: 'EXECUTION_INCOMPLETE' }
    : { classification: 'BEHAVIORAL_REGRESSION', category: 'PROBE_FAILED' };
  if (comparison.probeOutput === 'changed') return { classification: 'BEHAVIORAL_REGRESSION', category: 'PROBE_OUTPUT_CHANGED' };
  if (comparison.suiteOutput === 'changed') return { classification: 'UNEXPLAINED_SUITE_OUTPUT', category: 'UNEXPLAINED_SUITE_OUTPUT' };
  return { classification: 'CLEAN_UPGRADE', category: comparison.suiteOutput === 'runner-noise' ? 'RUNNER_NOISE' : 'MATCHED' };
}

function incomplete(check: ProcessResult | undefined): boolean {
  return !!check && (check.exitCode === null || check.timedOut || !!check.signal);
}

function skippedDiagnostics(category: StageDiagnostics['category']): StageDiagnostics {
  return { category, suite: 'not-run', suiteCount: null, probe: 'not-run', probeSkipReason: 'verification-stopped',
    suiteOutput: 'not-compared', probeOutput: 'not-compared' };
}

function stoppedStage(stage: UpgradeStage, classification: Classification, start: number, summary: string, category: StageDiagnostics['category']) {
  const observed = result(stage, classification, start, summary);
  upgradeEvidence.set(observed, { normalizedOutput: '', executionIncomplete: category === 'EXECUTION_INCOMPLETE', diagnostics: skippedDiagnostics(category) });
  return observed;
}

async function checkUpgrade(stage: UpgradeStage, cwd: string, repo: TargetRepoConfig, baseline: BaselineExperiment,
  start: number, probe?: CommandArgs, verifyBoundary?: VerifyBoundary, contain: Containment = false): Promise<UpgradeStageResult> {
  let build: ProcessResult | undefined;
  try {
    if (await hasBuildScript(cwd)) build = await capture(cwd, ['npm', 'run', 'build'], contain);
  } catch (error) {
    if (error instanceof ProcessTerminationUnconfirmed) throw error;
    return stoppedStage(stage, 'COMPILE_FAIL', start, 'Unable to read build configuration', 'EXECUTION_INCOMPLETE');
  }
  if (build && !passed(build)) {
    const normalizedOutput = normalizedCapture('build', build, cwd, baseline.normalizeEvidence);
    const diff = computeNormalizedDiff('', normalizedOutput);
    const observed = result(stage, 'COMPILE_FAIL', start, `Build did not pass\n${diff.summary}`);
    upgradeEvidence.set(observed, { normalizedOutput: baseline.normalizeDiagnosticEvidence
      ? normalizedCapture('build', build, cwd, baseline.normalizeDiagnosticEvidence) : normalizedOutput,
      executionIncomplete: incomplete(build), diagnostics: skippedDiagnostics(incomplete(build) ? 'EXECUTION_INCOMPLETE' : 'COMPILE_FAILURE') });
    return observed;
  }
  if (build && verifyBoundary && !await verifyBoundary()) {
    return stoppedStage(stage, 'RUNTIME_CRASH', start, 'Checkout changed after build verification', 'CHECKOUT_CHANGED');
  }
  const evidence = await testEvidence(cwd, parseTestCommand(repo.testCommand), probe, baseline.normalizeEvidence, verifyBoundary,
    baseline.probeCaseNames ?? baseline.probeTestCaseNames, contain);
  const comparison = compareOutput(baseline, evidence);
  const verdict = evidence.boundaryChanged ? { classification: 'RUNTIME_CRASH', category: 'CHECKOUT_CHANGED' } as const : classify(evidence, comparison);
  const [suite, probeRun] = evidence.checks;
  const summary = verdict.classification === 'UNEXPLAINED_SUITE_OUTPUT' ? 'Passing suite output changed without evidence of a behavioral regression' :
    evidence.boundaryChanged ? 'Checkout changed after existing-suite verification' : computeNormalizedDiff(baseline.normalizedOutput, evidence.normalizedOutput).summary;
  const observed: UpgradeStageResult = verdict.classification === 'UNEXPLAINED_SUITE_OUTPUT'
    ? { stage, classification: verdict.classification, existingTestsPassed: true, probeTestsPassed: evidence.probeTestsPassed,
      normalizedDiffSummary: summary, durationMs: performance.now() - start }
    : result(stage, verdict.classification, start, summary, evidence.existingTestsPassed, evidence.probeTestsPassed);
  const diagnostics = baseline.normalizeDiagnosticEvidence
    ? evidence.checks.map((check, index) => index === 0 ? normalizedCapture('existing tests', check, cwd, baseline.normalizeDiagnosticEvidence)
      : normalizedProbeCapture(check, cwd, probe, baseline.normalizeDiagnosticEvidence)).join('\n')
    : evidence.normalizedOutput;
  upgradeEvidence.set(observed, { suiteStdout: suite?.stdout, suiteStderr: suite?.stderr,
    normalizedOutput: diagnostics, executionIncomplete: evidence.checks.some(incomplete) || verdict.category === 'EXECUTION_INCOMPLETE', diagnostics: { ...comparison, category: verdict.category,
      suite: incomplete(suite) ? 'incomplete' : evidence.existingTestsPassed ? 'passed' : 'failed',
      suiteCount: extractExecutedTestCount(suite?.stdout ?? '') ?? extractExecutedTestCount(suite?.stderr ?? ''),
      probe: !probeRun ? 'not-run' : incomplete(probeRun) ? 'incomplete' : evidence.probeTestsPassed ? 'passed' : passed(probeRun) ? 'not-run' : 'failed',
      ...(!probeRun ? { probeSkipReason: probe ? 'verification-stopped' : baseline.probeSkipReason ?? 'not-configured' }
        : passed(probeRun) && !evidence.probeTestsPassed ? { probeSkipReason: 'cases-not-observed' } : {}) } });
  return observed;
}

export async function runStageB(worktreePath: string, repo: TargetRepoConfig, candidate: UpgradeCandidate,
  stageA: BaselineExperiment, probeCommandArgs?: CommandArgs, installer?: Installer,
  beforeVerification?: VerifyBoundary, betweenCommands?: VerifyBoundary, contain: Containment = false): Promise<UpgradeStageResult> {
  const start = performance.now();
  const probe = requireBaseline(repo, stageA, probeCommandArgs);
  try {
    const installed = await applyRawUpgrade(worktreePath, candidate, installer);
    if (!passed(installed)) return stoppedStage('RAW_UPGRADE', 'INSTALL_FAIL', start, 'Dependency installation did not pass', incomplete(installed) ? 'EXECUTION_INCOMPLETE' : 'INSTALL_FAILED');
  } catch (error) {
    if (error instanceof ProcessTerminationUnconfirmed) throw error;
    return stoppedStage('RAW_UPGRADE', 'INSTALL_FAIL', start, 'Unable to apply or install the raw upgrade', 'INSTALL_FAILED');
  }
  if (beforeVerification && !await beforeVerification()) {
    return stoppedStage('RAW_UPGRADE', 'RUNTIME_CRASH', start, 'Raw upgrade failed its pre-verification audit', 'CHECKOUT_CHANGED');
  }
  return checkUpgrade('RAW_UPGRADE', worktreePath, repo, stageA, start, probe, betweenCommands, contain);
}

export async function runStageC(worktreePath: string, repo: TargetRepoConfig,
  stageA: BaselineExperiment, probeCommandArgs?: CommandArgs, betweenCommands?: VerifyBoundary, contain: Containment = false): Promise<UpgradeStageResult> {
  const probe = requireBaseline(repo, stageA, probeCommandArgs);
  return checkUpgrade('REPAIRED_UPGRADE', worktreePath, repo, stageA, performance.now(), probe, betweenCommands, contain);
}
