import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { JsonObject } from '@future-agi/omega-core';
import { parseStageExperimentResult } from '../contracts/schemas.js';
import { checkoutFingerprint, engineerGit } from '../agents/engineer-audit.js';
import { inside, isCommit, isMissing, object, sha256 } from '../agents/analyst-safety.js';
import { previewTree } from './pr-lifecycle-git.js';
import { installedDependencyFingerprint } from '../agents/repair-execution-inputs.js';
import { restoreRegressionSnapshot, stopInterruptedWriter } from './regression-rollback.js';
import { EngineerCheckpointError, runMigrationEngineering, runSonarGateRepairLoop, validateEngineerInput } from '../agents/migration-engineer.js';
import type { EngineerObservation, EngineerPhase, EngineerStep, EngineeringInput, EngineeringResult,
  MigrationEngineeringInput, SonarGateRepairInput } from '../agents/migration-engineer.js';
import { getOmegaCheckpointFile, redactOmegaCredential } from '../integrations/omega-runtime.js';
import type { OmegaRuntime } from '../integrations/omega-runtime.js';
import { atomicStateWrite, stateEntry, stateFile } from '../integrations/state-files.js';
import { checkoutMutationLeasePath, withWorkflowLease } from './pr-lifecycle-journal.js';

const statuses = ['CLEAN_UPGRADE', 'INSTALL_FAIL', 'REPAIRED', 'REPAIR_FAILED', 'SONAR_REPAIRED', 'SONAR_REPAIR_FAILED',
  'CHEAT_ABORT', 'INVALID_INPUT', 'SETUP_FAILED', 'CHECKPOINT_FAILED', 'RECOVERY_REQUIRED', 'CONTINUE'] as const;
const codes = ['PROBE_HASH_MISMATCH', 'PROBE_PATH_MODIFIED', 'TEST_SUPPRESSION_ADDED', 'LINT_OR_TYPE_SUPPRESSION_ADDED',
  'SONAR_SUPPRESSION_ADDED', 'TEST_COUNT_REDUCED', 'TARGET_DEPENDENCY_REVERTED', 'FORBIDDEN_PATH_MODIFIED'] as const;
const reasons = ['BUDGET_EXHAUSTED', 'RAW_AUDIT_FAILED', 'EXECUTION_SETUP', 'WORKTREE_SETUP', 'CHECKPOINT_UNAVAILABLE',
  'MUTATION_UNCERTAIN', 'INVALID_HANDOFF'] as const;

function encode(observed: EngineerObservation): JsonObject {
  const stage = observed.stage;
  return {
    status: observed.status, durationMs: observed.durationMs, invoked: observed.invoked ?? false,
    failureReason: observed.failureReason ?? null, antiCheatPassed: observed.audit?.passed ?? null, lockfile: observed.lockfile ?? null,
    violationCodes: [...new Set(observed.audit?.violations.map(({ code }) => code))],
    ...(observed.candidateTestCount === undefined ? {} : { candidateTestCount: observed.candidateTestCount }),
    ...(stage ? { stageStatus: { stage: stage.stage, classification: stage.classification,
      durationMs: stage.durationMs, existingTestsPassed: stage.existingTestsPassed, probeTestsPassed: stage.probeTestsPassed } } : {}),
  };
}

function decode(raw: unknown): EngineerObservation {
  const envelope = object(raw);
  const data = envelope?.ok === true ? object(envelope.content) : undefined;
  const status = statuses.find((value) => value === data?.status);
  if (!data || !status || typeof data.durationMs !== 'number' || !Number.isFinite(data.durationMs) || data.durationMs < 0
    || typeof data.invoked !== 'boolean' || !Array.isArray(data.violationCodes)) throw new EngineerCheckpointError();
  const violationCodes = codes.filter((value) => (data.violationCodes as unknown[]).includes(value));
  if (violationCodes.length !== data.violationCodes.length) throw new EngineerCheckpointError();
  const stage = data.stageStatus ? parseStageExperimentResult({ ...object(data.stageStatus), normalizedDiffSummary: 'Diagnostics were not checkpointed' }) : undefined;
  const lockfile = data.lockfile === 'package-lock.json' || data.lockfile === 'npm-shrinkwrap.json' ? data.lockfile : undefined;
  const count = data.candidateTestCount;
  return { status, durationMs: data.durationMs, invoked: data.invoked, stage, lockfile,
    ...(count === null || typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? { candidateTestCount: count } : {}),
    failureReason: reasons.find((value) => value === data.failureReason),
    audit: typeof data.antiCheatPassed === 'boolean' ? { passed: data.antiCheatPassed, checkedFiles: [],
      violations: violationCodes.map((code) => ({ code, snippet: '', filePath: '', message: 'Violation recorded during verification' })) } : undefined };
}

async function stateDirectory(input: EngineeringInput, runtime: OmegaRuntime): Promise<string> {
  const checkpoint = getOmegaCheckpointFile(runtime);
  if (!checkpoint || runtime.checkpointer.durability !== 'sync') throw new EngineerCheckpointError();
  const directory = await realpath(dirname(checkpoint));
  for (const path of [input.worktreePath, input.repo.localPath]) {
    const root = await realpath(path);
    if (!relative(root, directory) || inside(root, directory)) throw new EngineerCheckpointError();
  }
  if (relative(directory, dirname(checkpoint))) throw new EngineerCheckpointError();
  const entry = await lstat(checkpoint).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new EngineerCheckpointError();
  return directory;
}

async function reserve(directory: string, thread: string, regression?: JsonObject): Promise<((pid: number) => Promise<void>) | undefined> {
  const path = join(directory, `${thread}.started`);
  if (regression) {
    // The checkout mutation lease serializes this existence check and atomic write.
    if (await stateEntry(path)) throw new EngineerCheckpointError(true);
    const marker = { version: 1, generation: 0, ownerPid: process.pid, ...regression };
    const snapshotSeal = `${path}.snapshot`;
    if (await stateEntry(snapshotSeal)) throw new EngineerCheckpointError(true);
    await atomicStateWrite(snapshotSeal, snapshotDigest(marker));
    await atomicStateWrite(path, JSON.stringify(marker));
    return async (childPid: number) => atomicStateWrite(path, JSON.stringify({ ...marker, childPid }));
  }
  try {
    const handle = await open(path, 'wx', 0o600);
    try { await handle.sync(); } finally { await handle.close(); }
    return undefined;
  } catch (error) {
    const exists = error instanceof Error && 'code' in error && error.code === 'EEXIST';
    throw new EngineerCheckpointError(exists);
  }
}

async function journal(input: EngineeringInput, runtime: OmegaRuntime) {
  const directory = await stateDirectory(input, runtime);
  const { app, checkpointer } = runtime;
  const cwd = await realpath(input.worktreePath);
  const id = sha256(JSON.stringify([input.candidate.idempotencyKey, input.baseRef, cwd]));
  const handoff = sha256(JSON.stringify([input.repo, input.candidate, input.migrationPlan, input.probeManifest,
    input.baseline.testCommand, input.baseline.probeCommandArgs, input.baseline.normalizedOutput, input.maxRetries,
    input.sonarServerName ?? 'sonarqube', ...(input.bindTerminalCheckout ? ['bind-terminal-checkout'] : [])]));
  const fullBinding = (status: EngineerObservation['status']) => input.bindTerminalCheckout === true &&
    ['CLEAN_UPGRADE', 'REPAIRED', 'INSTALL_FAIL', 'REPAIR_FAILED', 'CHEAT_ABORT'].includes(status);
  const thread = (phase: EngineerPhase, attempt: number) => `nightshift-engineer-${id}-${phase}-${attempt}`;
  const completed = async (phase: EngineerPhase, attempt: number, binding = '', physical = thread(phase, attempt), incomplete = false) => {
    const head = await app.getWorkflowState(physical, { checkpointer });
    if (!head) return undefined;
    const stored = await checkpointer.store.get(head.runId);
    if (incomplete && stored && (stored.run.status === 'waiting' || stored.run.status === 'failed')) return undefined;
    if (stored?.run.status !== 'succeeded') throw new EngineerCheckpointError(true);
    const output = stored.run.steps.find(({ nodeId }) => nodeId === 'mutation')?.output;
    const content = object(object(output)?.content);
    if (content?.handoff !== handoff || content?.attempt !== attempt || content?.phase !== phase || content.binding !== binding) {
      throw new EngineerCheckpointError(true);
    }
    const observed = decode(output);
    const fingerprint = content.fingerprint;
    if ((needsFingerprint(observed) || fullBinding(observed.status)) && (typeof fingerprint !== 'string' || fingerprint.length !== 64)) throw new EngineerCheckpointError(true);
    return { observed, fingerprint: typeof fingerprint === 'string' ? fingerprint : undefined };
  };
  const recoveredRegressionAttempts = new Set<number>();
  const stepFor = (binding = ''): EngineerStep => {
    let expected: string | undefined;
    const assertFingerprint = async (fingerprint: string, includeProbe = false) => {
      try { if (await checkoutFingerprint(cwd, includeProbe ? undefined : input.probeManifest) === fingerprint) return; }
      catch { /* An unverifiable checkout is also unsafe to resume. */ }
      throw new EngineerCheckpointError(true);
    };
    return async (phase, attempt, execute) => {
      let mutationStarted = false;
      try {
        const logical = thread(phase, attempt);
        const regressionInput = phase === 'regression' && !binding ? input as MigrationEngineeringInput : undefined;
        const path = join(directory, `${logical}.started`);
        const marker = regressionInput ? await readRegressionMarker(path) : undefined;
        const physical = marker?.generation === 1 ? `${logical}-recovery-1` : logical;
        const prior = await completed(phase, attempt, binding, physical, marker?.generation === 0);
        if (prior) {
          if (physical !== logical) recoveredRegressionAttempts.add(attempt);
          expected = prior.fingerprint;
          if (expected && prior.observed.status !== 'CONTINUE') await assertFingerprint(expected, fullBinding(prior.observed.status));
          return { ...prior.observed, ...(expected && fullBinding(prior.observed.status) ? { checkoutBinding: expected } : {}) };
        }
        const metadata = { handoff, baselineCommit: input.baseRef, phase, attempt, binding };
        let threadId = physical;
        if (marker && regressionInput && expected) {
          await recoverRegression(path, marker, metadata, cwd, directory, regressionInput, expected);
          threadId = `${logical}-recovery-1`;
          recoveredRegressionAttempts.add(attempt);
        }
        if (expected) await assertFingerprint(expected);
        if (phase === 'regression' && !binding && !expected) throw new EngineerCheckpointError(true);
        const regression = phase === 'regression' && !binding && expected
          ? { ...metadata, ...await regressionSnapshot(cwd, directory, input, expected) } : undefined;
        const onSpawn = marker && regression
          ? async (childPid: number) => atomicStateWrite(path, JSON.stringify({ version: 1, generation: 1, ownerPid: process.pid, ...regression, childPid, recovery: 'REGRESSION_ROLLED_BACK' }))
          : await reserve(directory, threadId, regression);
        let observed: EngineerObservation | undefined;
        const workflow = defineWorkflow({ id: 'nightshift-migration-engineer', name: 'NightShift MigrationEngineer', steps: [
          toolStep('mutation', { name: 'nightshift_engineer_step', description: 'Execute one bounded engineering step.',
            inputSchema: { type: 'object' }, execute: async () => {
              mutationStarted = true;
              try {
                // An interrupted verification may leave a writer other than Tirion.
                const beforeVerification = regression ? async () => {
                  const current = await readRegressionMarker(path);
                  if (!current) throw new EngineerCheckpointError(true);
                  await atomicStateWrite(path, JSON.stringify({ ...current, verificationStarted: true }));
                } : undefined;
                observed = await execute(onSpawn, beforeVerification);
                expected = await observedFingerprint(cwd, input.probeManifest, observed, fullBinding(observed.status));
              } catch { throw new EngineerCheckpointError(true); }
              return { ...metadata, ...encode(observed), fingerprint: expected ?? null,
                ...(threadId !== logical ? { recovery: 'REGRESSION_ROLLED_BACK' } : {}) };
            } }),
        ] });
        const run = await app.runWorkflow(workflow, metadata, { threadId, checkpointer });
        if (run.status !== 'succeeded' || !observed || !await completed(phase, attempt, binding, threadId)) throw new EngineerCheckpointError(mutationStarted);
        return { ...observed, ...(expected && fullBinding(observed.status) ? { checkoutBinding: expected } : {}) };
      } catch (error) { throw new EngineerCheckpointError(mutationStarted || (error instanceof EngineerCheckpointError && error.recoveryRequired)); }
    };
  };
  const completedRegression = async (attempt: number) => {
    const logical = thread('regression', attempt);
    const marker = await readRegressionMarker(join(directory, `${logical}.started`));
    return completed('regression', attempt, '', marker?.generation === 1 ? `${logical}-recovery-1` : logical);
  };
  return { stepFor, completed, completedRegression, recoveredRegressionAttempts, leasePath: await checkoutMutationLeasePath(cwd) };
}

async function readRegressionMarker(path: string) {
  if (!await stateFile(path)) return undefined;
  const text = await readFile(path, 'utf8');
  if (!text) return undefined; // Legacy markers remain exclusive and are never recovered.
  let marker: Record<string, unknown> | undefined;
  try { marker = object(JSON.parse(text)); } catch { throw new EngineerCheckpointError(true); }
  if (marker?.version !== 1 || (marker.generation !== 0 && marker.generation !== 1)) throw new EngineerCheckpointError(true);
  return marker;
}

function snapshotDigest(marker: Record<string, unknown>): string {
  return sha256(JSON.stringify([marker.handoff, marker.baselineCommit, marker.phase, marker.attempt,
    marker.binding, marker.head, marker.indexTree, marker.worktreeTree, marker.fingerprint, marker.dependencies]));
}

async function recoverRegression(path: string, marker: Record<string, unknown>, metadata: JsonObject, cwd: string,
  directory: string, input: MigrationEngineeringInput, expected: string) {
  try {
    if (marker.generation !== 0 || marker.verificationStarted === true || marker.fingerprint !== expected || Object.entries(metadata).some(([key, value]) => marker[key] !== value)
      || (input.probeManifest && !input.verifyRecoveryArchive)) throw new EngineerCheckpointError(true);
    const seal = `${path}.snapshot`;
    if (!await stateFile(seal) || await readFile(seal, 'utf8') !== snapshotDigest(marker)) throw new EngineerCheckpointError(true);
    await input.verifyRecoveryArchive?.();
    await stopInterruptedWriter(marker.ownerPid, marker.childPid);
    if (typeof marker.dependencies !== 'string' || await installedDependencyFingerprint(cwd) !== marker.dependencies) {
      throw new EngineerCheckpointError(true);
    }
    if (marker.recovering !== true) await atomicStateWrite(path, JSON.stringify({ ...marker, recovering: true }));
    await restoreRegressionSnapshot(cwd, directory, input, marker, expected);
    await atomicStateWrite(path, JSON.stringify({ ...marker, generation: 1, ownerPid: process.pid, childPid: undefined,
      recovering: false, recovery: 'REGRESSION_ROLLED_BACK' }));
  } catch { throw new EngineerCheckpointError(true); }
}

async function regressionSnapshot(cwd: string, directory: string, input: EngineeringInput, fingerprint: string) {
  const head = (await engineerGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
  const indexTree = (await engineerGit(cwd, 'write-tree')).trim();
  const worktreeTree = await previewTree(cwd, directory, input.probeManifest);
  if (head !== input.baseRef || !isCommit(indexTree) || await checkoutFingerprint(cwd, input.probeManifest) !== fingerprint) {
    throw new EngineerCheckpointError(true);
  }
  const dependencies = await installedDependencyFingerprint(cwd);
  return { head, indexTree, worktreeTree, fingerprint, dependencies: dependencies ?? null };
}

async function observedFingerprint(cwd: string, probe: EngineeringInput['probeManifest'], observed: EngineerObservation, bindFullCheckout: boolean) {
  if (bindFullCheckout) return checkoutFingerprint(cwd);
  if (needsFingerprint(observed)) return checkoutFingerprint(cwd, probe);
}

function needsFingerprint(observed: EngineerObservation): boolean {
  return ['CONTINUE', 'CLEAN_UPGRADE', 'REPAIRED', 'SONAR_REPAIRED'].includes(observed.status);
}

export async function runMigrationEngineerWorkflow(input: MigrationEngineeringInput, runtime: OmegaRuntime): Promise<EngineeringResult> {
  const options = { ...input, redactEvidence: (text: string) => redactOmegaCredential(runtime, input.redactEvidence?.(text) ?? text) };
  try { validateEngineerInput(options); }
  catch { return { status: 'INVALID_INPUT', attempts: 0, failureReason: 'INVALID_HANDOFF' }; }
  let progress: Awaited<ReturnType<typeof journal>>;
  try { progress = await journal(options, runtime); }
  catch { return { status: 'CHECKPOINT_FAILED', attempts: 0, failureReason: 'CHECKPOINT_UNAVAILABLE' }; }
  try {
    const result = await withWorkflowLease(progress.leasePath, () => runMigrationEngineering(options, progress.stepFor()));
    return progress.recoveredRegressionAttempts.size ? { ...result, recoveredRegressionAttempts: [...progress.recoveredRegressionAttempts] } : result;
  } catch { return { status: 'RECOVERY_REQUIRED', attempts: 0, failureReason: 'MUTATION_UNCERTAIN' }; }
}

/** Stage 4 supplies failed-gate evidence for draftHead. This workflow never publishes or clears the cloud gate. */
export async function runSonarEngineerWorkflow(input: SonarGateRepairInput, runtime: OmegaRuntime): Promise<EngineeringResult> {
  const options = { ...input, redactEvidence: (text: string) => redactOmegaCredential(runtime, input.redactEvidence?.(text) ?? text) };
  try { validateEngineerInput(options, options); }
  catch { return { status: 'INVALID_INPUT', attempts: 0, failureReason: 'INVALID_HANDOFF', cloudGateVerified: false }; }
  try {
    const progress = await journal(options, runtime);
    const raw = await progress.completed('stage-b', 0);
    const prior = input.attemptsUsed === 0 ? raw : await progress.completedRegression(input.attemptsUsed);
    if (prior?.observed.status !== (input.attemptsUsed === 0 ? 'CLEAN_UPGRADE' : 'REPAIRED')) throw new EngineerCheckpointError();
    return await withWorkflowLease(progress.leasePath, () =>
      runSonarGateRepairLoop({ ...options, requiredLockfile: raw?.observed.lockfile }, progress.stepFor(input.draftHead)));
  } catch (error) {
    return error instanceof EngineerCheckpointError && error.recoveryRequired
      ? { status: 'RECOVERY_REQUIRED', attempts: 0, failureReason: 'MUTATION_UNCERTAIN', cloudGateVerified: false }
      : { status: 'CHECKPOINT_FAILED', attempts: 0, failureReason: 'CHECKPOINT_UNAVAILABLE', cloudGateVerified: false };
  }
}
