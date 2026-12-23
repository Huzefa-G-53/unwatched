import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { JsonObject } from '@future-agi/omega-core';
import { parseStageExperimentResult } from '../contracts/schemas.js';
import { authorizeWorktree, checkoutFingerprint, effectiveLockfile, engineerGit } from '../agents/engineer-audit.js';
import { inside, isCommit, isMissing, object, sha256 } from '../agents/analyst-safety.js';
import { previewTree } from './pr-lifecycle-git.js';
import { installedDependencyFingerprint } from '../agents/repair-execution-inputs.js';
import { assertInterruptedWriterGone, restoreRegressionSnapshot } from './regression-rollback.js';
import { passed, runStageCommand } from '../engine/stage-command.js';
import { decodeRepairDiagnostics, decodeStageDiagnostics } from '../engine/verification-diagnostics.js';
import { captureProcessIdentity } from '../engine/process-identity.js';
import type { WindowsJobEvidence } from '../engine/windows-job.js';
import { EngineerCheckpointError, runMigrationEngineering, runSonarGateRepairLoop, validateEngineerInput } from '../agents/migration-engineer.js';
import type { EngineerObservation, EngineerPhase, EngineerStep, EngineeringInput, EngineeringResult,
  MigrationEngineeringInput, SonarGateRepairInput } from '../agents/migration-engineer.js';
import { getOmegaCheckpointFile, redactOmegaCredential } from '../integrations/omega-runtime.js';
import type { OmegaRuntime } from '../integrations/omega-runtime.js';
import { atomicStateWrite, stateEntry, stateFile } from '../integrations/state-files.js';
import { checkoutMutationLeasePath, withWorkflowLease } from './pr-lifecycle-journal.js';
import { shiftEvents } from '../runs/shift-logger.js';

const statuses = ['CLEAN_UPGRADE', 'INSTALL_FAIL', 'REPAIRED', 'REPAIR_FAILED', 'SONAR_REPAIRED', 'SONAR_REPAIR_FAILED',
  'CHEAT_ABORT', 'INVALID_INPUT', 'SETUP_FAILED', 'CHECKPOINT_FAILED', 'RECOVERY_REQUIRED', 'CONTINUE',
  'DEFERRED_UNEXPLAINED_OUTPUT', 'REPAIR_SETUP_ISOLATED', 'REPAIR_QUARANTINED'] as const;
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
    ...(observed.diagnostics ? { diagnostics: { ...observed.diagnostics } } : {}),
    ...(observed.repairDiagnostics ? { repairDiagnostics: { ...observed.repairDiagnostics } } : {}),
    ...(observed.unchangedSetupDependencies ? { unchangedSetupDependencies: observed.unchangedSetupDependencies } : {}),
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
  const repairDiagnostics = data.repairDiagnostics === undefined ? undefined : decodeRepairDiagnostics(data.repairDiagnostics);
  const dependencies = data.unchangedSetupDependencies;
  if (status === 'REPAIR_SETUP_ISOLATED' && (!(typeof dependencies === 'string' && /^(?:[a-f0-9]{64}|absent)$/.test(dependencies)) ||
    repairDiagnostics?.transport !== 'permission-denied' || repairDiagnostics.kind !== 'exit' || !data.invoked || data.antiCheatPassed !== true)) {
    throw new EngineerCheckpointError(true);
  }
  if (status === 'REPAIR_QUARANTINED' && (repairDiagnostics?.transport !== 'permission-denied' ||
    repairDiagnostics.kind !== 'exit' || !data.invoked)) {
    throw new EngineerCheckpointError(true);
  }
  return { status, durationMs: data.durationMs, invoked: data.invoked, stage, lockfile,
    ...(data.diagnostics === undefined ? {} : { diagnostics: decodeStageDiagnostics(data.diagnostics) }), repairDiagnostics,
    ...(status === 'REPAIR_SETUP_ISOLATED' && typeof dependencies === 'string' ? { unchangedSetupDependencies: dependencies } : {}),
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

async function reserve(directory: string, thread: string, snapshot?: JsonObject): Promise<((pid: number) => Promise<void>) | undefined> {
  const path = join(directory, `${thread}.started`);
  if (snapshot) {
    // The checkout mutation lease serializes this existence check and atomic write.
    if (await stateEntry(path)) throw new EngineerCheckpointError(true);
    const marker = { version: 1, generation: 0, ownerPid: process.pid, ...await captureProcessIdentity(), ...snapshot };
    const snapshotSeal = `${path}.snapshot`;
    if (await stateEntry(snapshotSeal)) throw new EngineerCheckpointError(true);
    await atomicStateWrite(snapshotSeal, snapshotDigest(marker));
    await atomicStateWrite(path, JSON.stringify(marker));
    return (childPid: number, job?: WindowsJobEvidence) => recordChild(path, marker, childPid, job);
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

async function recordChild(path: string, marker: Record<string, unknown>, childPid: number, windowsJob?: WindowsJobEvidence) {
  if (windowsJob && windowsJob.ownerStart !== marker.processStartTime) throw new EngineerCheckpointError(true);
  const { recordedUptimeSec, processStartTime } = await captureProcessIdentity(childPid);
  await atomicStateWrite(path, JSON.stringify({ ...marker, childPid, childRecordedUptimeSec: recordedUptimeSec,
    childProcessStartTime: processStartTime, windowsJob }));
}

function recoverableUncertain(observed: EngineerObservation): boolean {
  return observed.status === 'RECOVERY_REQUIRED' && observed.failureReason === 'MUTATION_UNCERTAIN' &&
    observed.audit?.passed !== false && observed.repairDiagnostics?.transport !== 'permission-denied' &&
    observed.repairDiagnostics?.kind !== 'exit';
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
    ['CLEAN_UPGRADE', 'REPAIRED', 'INSTALL_FAIL', 'REPAIR_FAILED', 'CHEAT_ABORT', 'DEFERRED_UNEXPLAINED_OUTPUT', 'REPAIR_SETUP_ISOLATED', 'REPAIR_QUARANTINED'].includes(status);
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
    // An unconfirmed writer exit is persisted as a completed RECOVERY_REQUIRED step so
    // repairDiagnostics survive. Allow one guarded recovery check while generation === 0.
    if (incomplete && recoverableUncertain(observed)) return undefined;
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
        const migration = !binding ? input as MigrationEngineeringInput : undefined;
        // Local-only Stage B still records the native writer, but cannot replay without a recreation strategy.
        const resumable = phase === 'regression' || (phase === 'stage-b' &&
          (migration?.recreateInterruptedCheckout !== undefined || migration?.verifyRecoveryArchive !== undefined));
        const path = join(directory, `${logical}.started`);
        const marker = resumable ? await readRegressionMarker(path) : undefined;
        const physical = marker?.generation === 1 ? `${logical}-recovery-1` : logical;
        const prior = await completed(phase, attempt, binding, physical, marker?.generation === 0);
        if (prior) {
          if (phase === 'regression' && physical !== logical) recoveredRegressionAttempts.add(attempt);
          expected = prior.fingerprint;
          if (expected && prior.observed.status !== 'CONTINUE') {
            try {
              await assertFingerprint(expected, fullBinding(prior.observed.status));
              if (prior.observed.status === 'REPAIR_SETUP_ISOLATED') await verifyUnchangedSetup(cwd, input, prior.observed, marker, path);
            } catch (error) {
              if (prior.observed.status !== 'REPAIR_SETUP_ISOLATED') throw error;
              return { ...prior.observed, status: 'RECOVERY_REQUIRED', failureReason: 'MUTATION_UNCERTAIN' };
            }
          }
          return { ...prior.observed, ...(expected && fullBinding(prior.observed.status) ? { checkoutBinding: expected } : {}) };
        }
        const metadata = { handoff, baselineCommit: input.baseRef, phase, attempt, binding };
        let threadId = physical;
        let restarted: Record<string, unknown> | undefined;
        if (marker && migration) {
          const previous = phase === 'stage-b' ? marker.fingerprint : expected;
          if (typeof previous !== 'string') throw new EngineerCheckpointError(true);
          restarted = await recoverMutation(path, marker, metadata, cwd, directory, migration, previous);
          expected = restarted.recovery === 'REGRESSION_VERIFICATION_RESUMED' ? String(restarted.verificationFingerprint) : previous;
          threadId = `${logical}-recovery-1`;
          if (phase === 'regression') recoveredRegressionAttempts.add(attempt);
        }
        if (expected) await assertFingerprint(expected);
        if (phase === 'regression' && !binding && !expected) throw new EngineerCheckpointError(true);
        const snapshot = resumable && !restarted
          ? { ...metadata, ...await regressionSnapshot(cwd, directory, input, expected ?? await checkoutFingerprint(cwd, input.probeManifest)) }
          : undefined;
        const reserved = restarted || await reserve(directory, threadId, snapshot);
        const onSpawn = reserved ? async (childPid: number, job?: WindowsJobEvidence) => {
          const current = await readRegressionMarker(path);
          if (!current) throw new EngineerCheckpointError(true);
          await recordChild(path, current, childPid, job);
        } : undefined;
        let observed: EngineerObservation | undefined;
        const workflow = defineWorkflow({ id: 'nightshift-migration-engineer', name: 'NightShift MigrationEngineer', steps: [
          toolStep('mutation', { name: 'nightshift_engineer_step', description: 'Execute one bounded engineering step.',
            inputSchema: { type: 'object' }, execute: async () => {
              mutationStarted = true;
              try {
                // An interrupted verification may leave a writer other than Tirion.
                const resumeVerification = restarted?.recovery === 'REGRESSION_VERIFICATION_RESUMED';
                const beforeVerification = (snapshot || restarted) ? async (editVerified?: boolean) => {
                  const current = await readRegressionMarker(path);
                  if (!current) throw new EngineerCheckpointError(true);
                  const verification = phase === 'regression' && editVerified ? {
                    verificationFingerprint: await checkoutFingerprint(cwd, input.probeManifest),
                    verificationDependencies: await installedDependencyFingerprint(cwd),
                  } : undefined;
                  await atomicStateWrite(path, JSON.stringify({ ...current, verificationStarted: true, ...verification,
                    ...(verification ? { verificationSeal: verificationDigest({ ...current, ...verification }) } : {}),
                    childPid: undefined, childRecordedUptimeSec: undefined, childProcessStartTime: undefined, windowsJob: undefined }));
                } : undefined;
                // Do not mistake the previous transport's dead PID for a writer whose spawn is not yet recorded.
                const beforeSpawn = onSpawn ? async () => {
                  const current = await readRegressionMarker(path);
                  if (!current) throw new EngineerCheckpointError(true);
                  await atomicStateWrite(path, JSON.stringify({ ...current, childPid: undefined,
                    childRecordedUptimeSec: undefined, childProcessStartTime: undefined, windowsJob: undefined }));
                } : undefined;
                observed = await execute(onSpawn, beforeVerification, beforeSpawn, resumeVerification);
                if (phase === 'regression' && attempt === 1 && !restarted && input.bindTerminalCheckout &&
                  observed.status === 'SETUP_FAILED' && observed.unchangedSetupDependencies && observed.repairDiagnostics?.transport === 'permission-denied') {
                  try {
                    await verifyUnchangedSetup(cwd, input, observed, await readRegressionMarker(path), path);
                    observed.status = 'REPAIR_SETUP_ISOLATED';
                  } catch { observed = { ...observed, status: 'RECOVERY_REQUIRED', failureReason: 'MUTATION_UNCERTAIN' }; }
                }
                expected = await observedFingerprint(cwd, input.probeManifest, observed, fullBinding(observed.status));
              } catch { throw new EngineerCheckpointError(true); }
              return { ...metadata, ...encode(observed), fingerprint: expected ?? null,
                ...(restarted ? { recovery: restarted.recovery === 'REGRESSION_VERIFICATION_RESUMED' ? 'REGRESSION_VERIFICATION_RESUMED' : phase === 'stage-b' ? 'STAGE_B_RECREATED' : 'REGRESSION_ROLLED_BACK' } : {}) };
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
  const canReclaimFencedWriter = async (leaseOwnerPid: number, input: MigrationEngineeringInput) => {
    try {
      for (let attempt = 1; attempt <= input.maxRetries; attempt++) {
        const logical = thread('regression', attempt);
        const path = join(directory, `${logical}.started`);
        const marker = await readRegressionMarker(path);
        if (!marker || marker.generation !== 0 || marker.verificationStarted === true || marker.ownerPid !== leaseOwnerPid) continue;
        const metadata = { handoff, baselineCommit: input.baseRef, phase: 'regression', attempt, binding: '' };
        if (Object.entries(metadata).some(([key, value]) => marker[key] !== value)) continue;
        const priorStep = attempt === 1 ? await completed('stage-b', 0) : await completedRegression(attempt - 1);
        if (!priorStep?.fingerprint || marker.fingerprint !== priorStep.fingerprint) return false;
        if (await completed('regression', attempt, '', logical, true)) return false;
        const seal = `${path}.snapshot`;
        if (!await stateFile(seal) || await readFile(seal, 'utf8') !== snapshotDigest(marker)) return false;
        if (input.probeManifest && !input.verifyRecoveryArchive) return false;
        await authorizeWorktree(cwd, input.repo, input.baseRef);
        await assertInterruptedWriterGone(marker, input.confirmWriterTreeStopped);
        await input.verifyRecoveryArchive?.();
        return typeof marker.dependencies === 'string' && await installedDependencyFingerprint(cwd) === marker.dependencies;
      }
      return false;
    } catch { return false; }
  };
  return { stepFor, completed, completedRegression, recoveredRegressionAttempts, canReclaimFencedWriter, leasePath: await checkoutMutationLeasePath(cwd) };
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

async function verifyUnchangedSetup(cwd: string, input: EngineeringInput, observed: EngineerObservation,
  marker: Record<string, unknown> | undefined, path: string) {
  const seal = `${path}.snapshot`;
  if (!marker || marker.generation !== 0 || marker.verificationStarted === true || marker.attempt !== 1 || marker.phase !== 'regression' ||
    !await stateFile(seal) || await readFile(seal, 'utf8') !== snapshotDigest(marker) ||
    typeof observed.unchangedSetupDependencies !== 'string' || marker.dependencies !== observed.unchangedSetupDependencies ||
    await installedDependencyFingerprint(cwd) !== marker.dependencies || await checkoutFingerprint(cwd, input.probeManifest) !== marker.fingerprint) {
    throw new EngineerCheckpointError(true);
  }
}

function verificationDigest(marker: Record<string, unknown>): string {
  return sha256(JSON.stringify([snapshotDigest(marker), marker.verificationFingerprint, marker.verificationDependencies]));
}

async function recoverMutation(path: string, marker: Record<string, unknown>, metadata: JsonObject, cwd: string,
  directory: string, input: MigrationEngineeringInput, expected: string) {
  let boundary = 'SEALED_SNAPSHOT';
  try {
    if (marker.generation !== 0 || marker.fingerprint !== expected || Object.entries(metadata).some(([key, value]) => marker[key] !== value)
      || (input.probeManifest && !input.verifyRecoveryArchive)) throw new EngineerCheckpointError(true);
    const seal = `${path}.snapshot`;
    if (!await stateFile(seal) || await readFile(seal, 'utf8') !== snapshotDigest(marker)) throw new EngineerCheckpointError(true);
    boundary = 'PINNED_CHECKOUT';
    await authorizeWorktree(cwd, input.repo, input.baseRef);
    boundary = 'WRITER_TERMINATION';
    await assertInterruptedWriterGone(marker, input.confirmWriterTreeStopped);
    const restarted = { ...marker, generation: 1, ownerPid: process.pid, ...await captureProcessIdentity(),
      childPid: undefined, childRecordedUptimeSec: undefined, childProcessStartTime: undefined, windowsJob: undefined,
      recovery: metadata.phase === 'stage-b' ? 'STAGE_B_RECREATED' : 'REGRESSION_ROLLED_BACK' };
    if (marker.verificationStarted === true) {
      boundary = 'VERIFICATION_BINDING';
      if (metadata.phase !== 'regression' || !input.verifyRecoveryArchive ||
        typeof marker.verificationFingerprint !== 'string' || typeof marker.verificationDependencies !== 'string' ||
        marker.verificationSeal !== verificationDigest(marker) ||
        await checkoutFingerprint(cwd, input.probeManifest) !== marker.verificationFingerprint ||
        await installedDependencyFingerprint(cwd) !== marker.verificationDependencies) throw new EngineerCheckpointError(true);
      await input.verifyRecoveryArchive();
      const verified = { ...restarted, recovery: 'REGRESSION_VERIFICATION_RESUMED' };
      await atomicStateWrite(path, JSON.stringify(verified));
      return verified;
    }
    if (input.recreateInterruptedCheckout) {
      await verifyRecreationSnapshot(cwd, input, marker);
      await input.recreateInterruptedCheckout(async checkout => {
        await restoreRecreatedSnapshot(checkout, input, marker, expected);
      }, async () => atomicStateWrite(path, JSON.stringify(restarted)));
    } else {
      boundary = 'LOCAL_STAGE_B_REPLAY_UNSUPPORTED';
      if (metadata.phase !== 'regression') throw new EngineerCheckpointError(true);
      boundary = 'OWNER_BINDING_OR_PROBE_ARCHIVE';
      await input.verifyRecoveryArchive?.();
      boundary = 'INSTALLED_DEPENDENCIES';
      if (typeof marker.dependencies !== 'string' || await installedDependencyFingerprint(cwd) !== marker.dependencies) {
        throw new EngineerCheckpointError(true);
      }
      boundary = 'IN_PLACE_CHECKOUT_ROLLBACK';
      await atomicStateWrite(path, JSON.stringify(restarted));
      await restoreRegressionSnapshot(cwd, directory, input, marker, expected);
    }
    return restarted;
  } catch {
    if (!input.recreateInterruptedCheckout) await shiftEvents.getStore()?.('RECOVERY_BOUNDARY_BLOCKED', { boundary });
    throw new EngineerCheckpointError(true);
  }
}

async function verifyRecreationSnapshot(cwd: string, input: EngineeringInput, marker: Record<string, unknown>) {
  const { head, indexTree, worktreeTree, dependencies } = marker;
  if (head !== input.baseRef || !isCommit(indexTree) || !isCommit(worktreeTree) ||
    (dependencies !== 'absent' && (typeof dependencies !== 'string' || !/^[a-f0-9]{64}$/.test(dependencies)))) {
    throw new EngineerCheckpointError(true);
  }
  await engineerGit(cwd, 'cat-file', '-e', `${indexTree}^{tree}`);
  await engineerGit(cwd, 'cat-file', '-e', `${worktreeTree}^{tree}`);
  return { indexTree, worktreeTree, dependencies };
}

async function restoreRecreatedSnapshot(cwd: string, input: EngineeringInput, marker: Record<string, unknown>, expected: string) {
  const { indexTree, worktreeTree, dependencies } = await verifyRecreationSnapshot(cwd, input, marker);
  // These trees were sealed before the interrupted writer started. Apply them only to the newly created checkout.
  await engineerGit(cwd, 'read-tree', '--reset', '-u', worktreeTree);
  await engineerGit(cwd, 'read-tree', indexTree);
  if (await checkoutFingerprint(cwd, input.probeManifest) !== expected) throw new EngineerCheckpointError(true);
  if (dependencies !== 'absent' && (!await effectiveLockfile(cwd) ||
    !passed(await runStageCommand(cwd, ['npm', 'ci', '--ignore-scripts'], 300_000)))) throw new EngineerCheckpointError(true);
  if (await installedDependencyFingerprint(cwd) !== dependencies) throw new EngineerCheckpointError(true);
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
    const result = await withWorkflowLease(progress.leasePath, () => runMigrationEngineering(options, progress.stepFor()),
      true, ownerPid => progress.canReclaimFencedWriter(ownerPid, options));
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
      runSonarGateRepairLoop({ ...options, requiredLockfile: raw?.observed.lockfile }, progress.stepFor(input.draftHead)), true);
  } catch (error) {
    return error instanceof EngineerCheckpointError && error.recoveryRequired
      ? { status: 'RECOVERY_REQUIRED', attempts: 0, failureReason: 'MUTATION_UNCERTAIN', cloudGateVerified: false }
      : { status: 'CHECKPOINT_FAILED', attempts: 0, failureReason: 'CHECKPOINT_UNAVAILABLE', cloudGateVerified: false };
  }
}
