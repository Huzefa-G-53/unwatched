import { performance } from 'node:perf_hooks';
import { stripVTControlCharacters } from 'node:util';
import { parseStageExperimentResult } from '../contracts/schemas.js';
import type { StageExperimentResult, TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { isMochaProbeCommand, isMochaProbeLauncher, mochaProbePassed, stableMochaProbeOutput } from './mocha-probe.js';
import { computeNormalizedDiff, normalizeOutput } from './normalizer.js';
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
  return { suiteStdout: existing.stdout, suiteStderr: existing.stderr, probeStdout: probe?.stdout ?? '', normalizedProbe,
    normalizedOutput: probe ? `${normalizedSuite}\n${normalizedProbe}` : normalizedSuite };
}

interface UpgradeEvidence {
  suiteStdout?: string | undefined;
  suiteStderr?: string | undefined;
  normalizedOutput: string;
  executionIncomplete: boolean;
}

const upgradeEvidence = new WeakMap<StageExperimentResult, UpgradeEvidence>();

/** In-memory observations only; not part of the stage artifact or workflow checkpoint. */
export function readUpgradeEvidence(result: StageExperimentResult): Readonly<UpgradeEvidence> | undefined {
  return upgradeEvidence.get(result);
}

type UpgradeStage = Exclude<StageExperimentResult['stage'], 'ORIGINAL'>;
type Classification = StageExperimentResult['classification'];
interface TestEvidence {
  checks: ProcessResult[];
  existingTestsPassed: boolean;
  probeTestsPassed: boolean;
  normalizedOutput: string;
  boundaryChanged?: boolean;
}

type VerifyBoundary = () => Promise<boolean>;
type Containment = boolean | import('./stage-command.js').VerificationProcess;

const compileError = /\b(?:error TS\d+|failed to compile|compilation failed|transform failed|build failed with \d+ errors?)\b/i;
const runtimeError = /\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_PACKAGE_PATH_NOT_EXPORTED|uncaught exception|unhandled rejection|fatal error|cannot (?:find|resolve) (?:module|package))\b/i;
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

async function testEvidence(cwd: string, tests: CommandArgs, probe?: CommandArgs, normalize?: BaselineExperiment['normalizeEvidence'],
  verifyBoundary?: VerifyBoundary, probeTestCaseNames?: readonly string[], contain: Containment = false): Promise<TestEvidence> {
  const existing = await capture(cwd, tests, contain);
  const normalized = normalizedCapture('existing tests', existing, cwd, normalize);
  if (!probe) {
    return { checks: [existing], existingTestsPassed: passed(existing), probeTestsPassed: true, normalizedOutput: normalized };
  }
  if (verifyBoundary && !await verifyBoundary()) {
    return { checks: [existing], existingTestsPassed: passed(existing), probeTestsPassed: false,
      normalizedOutput: normalized, boundaryChanged: true };
  }
  const observed = await capture(cwd, probe, contain);
  return {
    checks: [existing, observed], existingTestsPassed: passed(existing), probeTestsPassed: passed(observed)
      && (!isMochaProbeCommand(probe) || (isMochaProbeLauncher(probe)
        && mochaProbePassed(observed.stdout, cwd, probe.at(-1) ?? '', probeTestCaseNames ?? []))),
    normalizedOutput: `${normalized}\n${normalizedProbeCapture(observed, cwd, probe, normalize)}`,
  };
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
  const success = evidence.existingTestsPassed && evidence.probeTestsPassed;
  const experiment: BaselineExperiment = {
    result: result('ORIGINAL', success ? 'BASELINE_PASS' : 'BASELINE_FAIL', start, 'Baseline captured',
      evidence.existingTestsPassed, evidence.probeTestsPassed),
    normalizedOutput: evidence.normalizedOutput, testCommand: repo.testCommand,
    ...(probe ? { probeCommandArgs: probe } : {}),
    ...(names ? { probeTestCaseNames: names } : {}),
  };
  baselineChecks.set(experiment, evidence.checks);
  return experiment;
}

function requireBaseline(repo: TargetRepoConfig, baseline: BaselineExperiment, probe?: CommandArgs): CommandArgs | undefined {
  if (baseline.result.stage !== 'ORIGINAL' || baseline.result.classification !== 'BASELINE_PASS'
    || !baseline.result.existingTestsPassed || !baseline.result.probeTestsPassed) throw new Error('A passing Stage A baseline is required');
  if (baseline.testCommand !== repo.testCommand || (probe && JSON.stringify(probe) !== JSON.stringify(baseline.probeCommandArgs))) {
    throw new Error('Experiment must use the same test and probe commands as Stage A');
  }
  return baseline.probeCommandArgs;
}

function classify(evidence: TestEvidence, identical: boolean): Classification {
  const failed = evidence.checks.filter((check) => !passed(check));
  const output = failed.map((check) => stripVTControlCharacters(`${check.stderr}\n${check.stdout}`));
  if (output.some((text) => matchesDiagnostic(text, compileError, compileErrorPrefix))) return 'COMPILE_FAIL';
  if (failed.some((check) => check.timedOut || check.exitCode === null)
    || output.some((text) => matchesDiagnostic(text, runtimeError, runtimeErrorPrefix))) {
    return 'RUNTIME_CRASH';
  }
  return failed.length || !evidence.probeTestsPassed || !identical ? 'BEHAVIORAL_REGRESSION' : 'CLEAN_UPGRADE';
}

async function checkUpgrade(stage: UpgradeStage, cwd: string, repo: TargetRepoConfig, baseline: BaselineExperiment,
  start: number, probe?: CommandArgs, verifyBoundary?: VerifyBoundary, contain: Containment = false): Promise<StageExperimentResult> {
  let build: ProcessResult | undefined;
  try {
    if (await hasBuildScript(cwd)) build = await capture(cwd, ['npm', 'run', 'build'], contain);
  } catch (error) {
    if (error instanceof ProcessTerminationUnconfirmed) throw error;
    return result(stage, 'COMPILE_FAIL', start, 'Unable to read build configuration');
  }
  if (build && !passed(build)) {
    const normalizedOutput = normalizedCapture('build', build, cwd, baseline.normalizeEvidence);
    const diff = computeNormalizedDiff('', normalizedOutput);
    const observed = result(stage, 'COMPILE_FAIL', start, `Build did not pass\n${diff.summary}`);
    upgradeEvidence.set(observed, { normalizedOutput: baseline.normalizeDiagnosticEvidence
      ? normalizedCapture('build', build, cwd, baseline.normalizeDiagnosticEvidence) : normalizedOutput,
      executionIncomplete: build.exitCode === null || build.timedOut });
    return observed;
  }
  if (build && verifyBoundary && !await verifyBoundary()) {
    return result(stage, 'RUNTIME_CRASH', start, 'Checkout changed after build verification');
  }
  const evidence = await testEvidence(cwd, parseTestCommand(repo.testCommand), probe, baseline.normalizeEvidence, verifyBoundary, baseline.probeTestCaseNames, contain);
  if (evidence.boundaryChanged) return result(stage, 'RUNTIME_CRASH', start, 'Checkout changed after existing-suite verification');
  const diff = computeNormalizedDiff(baseline.normalizedOutput, evidence.normalizedOutput);
  const observed = result(stage, classify(evidence, diff.identical), start, diff.summary,
    evidence.existingTestsPassed, evidence.probeTestsPassed);
  const diagnostics = baseline.normalizeDiagnosticEvidence
    ? evidence.checks.map((check, index) => index === 0 ? normalizedCapture('existing tests', check, cwd, baseline.normalizeDiagnosticEvidence)
      : normalizedProbeCapture(check, cwd, probe, baseline.normalizeDiagnosticEvidence)).join('\n')
    : evidence.normalizedOutput;
  upgradeEvidence.set(observed, { suiteStdout: evidence.checks[0]?.stdout, suiteStderr: evidence.checks[0]?.stderr,
    normalizedOutput: diagnostics, executionIncomplete: evidence.checks.some(({ exitCode, timedOut }) => exitCode === null || timedOut) });
  return observed;
}

export async function runStageB(worktreePath: string, repo: TargetRepoConfig, candidate: UpgradeCandidate,
  stageA: BaselineExperiment, probeCommandArgs?: CommandArgs, installer?: Installer,
  beforeVerification?: VerifyBoundary, betweenCommands?: VerifyBoundary, contain: Containment = false): Promise<StageExperimentResult> {
  const start = performance.now();
  const probe = requireBaseline(repo, stageA, probeCommandArgs);
  try {
    const installed = await applyRawUpgrade(worktreePath, candidate, installer);
    if (!passed(installed)) return result('RAW_UPGRADE', 'INSTALL_FAIL', start, 'Dependency installation did not pass');
  } catch (error) {
    if (error instanceof ProcessTerminationUnconfirmed) throw error;
    return result('RAW_UPGRADE', 'INSTALL_FAIL', start, 'Unable to apply or install the raw upgrade');
  }
  if (beforeVerification && !await beforeVerification()) {
    return result('RAW_UPGRADE', 'RUNTIME_CRASH', start, 'Raw upgrade failed its pre-verification audit');
  }
  return checkUpgrade('RAW_UPGRADE', worktreePath, repo, stageA, start, probe, betweenCommands, contain);
}

export async function runStageC(worktreePath: string, repo: TargetRepoConfig,
  stageA: BaselineExperiment, probeCommandArgs?: CommandArgs, betweenCommands?: VerifyBoundary, contain: Containment = false): Promise<StageExperimentResult> {
  const probe = requireBaseline(repo, stageA, probeCommandArgs);
  return checkUpgrade('REPAIRED_UPGRADE', worktreePath, repo, stageA, performance.now(), probe, betweenCommands, contain);
}
