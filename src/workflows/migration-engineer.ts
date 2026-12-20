import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { JsonObject } from '@future-agi/omega-core';
import { parseStageExperimentResult } from '../contracts/schemas.js';
import { checkoutFingerprint } from '../agents/engineer-audit.js';
import { inside, isMissing, object, sha256 } from '../agents/analyst-safety.js';
import { EngineerCheckpointError, runMigrationEngineering, runSonarGateRepairLoop, validateEngineerInput } from '../agents/migration-engineer.js';
import type { EngineerObservation, EngineerPhase, EngineerStep, EngineeringInput, EngineeringResult,
  MigrationEngineeringInput, SonarGateRepairInput } from '../agents/migration-engineer.js';
import { getOmegaCheckpointFile, redactOmegaCredential } from '../integrations/omega-runtime.js';
import type { OmegaRuntime } from '../integrations/omega-runtime.js';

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

async function reserve(directory: string, thread: string): Promise<void> {
  const path = join(directory, `${thread}.started`);
  try {
    const handle = await open(path, 'wx', 0o600);
    try { await handle.sync(); } finally { await handle.close(); }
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
  const completed = async (phase: EngineerPhase, attempt: number, binding = '') => {
    const head = await app.getWorkflowState(thread(phase, attempt), { checkpointer });
    if (!head) return undefined;
    const stored = await checkpointer.store.get(head.runId);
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
        const prior = await completed(phase, attempt, binding);
        if (prior) {
          expected = prior.fingerprint;
          if (expected && prior.observed.status !== 'CONTINUE') await assertFingerprint(expected, fullBinding(prior.observed.status));
          return { ...prior.observed, ...(expected && fullBinding(prior.observed.status) ? { checkoutBinding: expected } : {}) };
        }
        const threadId = thread(phase, attempt);
        if (expected) await assertFingerprint(expected);
        await reserve(directory, threadId);
        let observed: EngineerObservation | undefined;
        const metadata = { handoff, baselineCommit: input.baseRef, phase, attempt, binding };
        const workflow = defineWorkflow({ id: 'nightshift-migration-engineer', name: 'NightShift MigrationEngineer', steps: [
          toolStep('mutation', { name: 'nightshift_engineer_step', description: 'Execute one bounded engineering step.',
            inputSchema: { type: 'object' }, execute: async () => {
              mutationStarted = true;
              try {
                observed = await execute();
                expected = await observedFingerprint(cwd, input.probeManifest, observed, fullBinding(observed.status));
              } catch { throw new EngineerCheckpointError(true); }
              return { ...metadata, ...encode(observed), fingerprint: expected ?? null };
            } }),
        ] });
        const run = await app.runWorkflow(workflow, metadata, { threadId, checkpointer });
        if (run.status !== 'succeeded' || !observed || !await completed(phase, attempt, binding)) throw new EngineerCheckpointError(mutationStarted);
        return { ...observed, ...(expected && fullBinding(observed.status) ? { checkoutBinding: expected } : {}) };
      } catch (error) { throw new EngineerCheckpointError(mutationStarted || (error instanceof EngineerCheckpointError && error.recoveryRequired)); }
    };
  };
  return { stepFor, completed };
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
  try { return await runMigrationEngineering(options, (await journal(options, runtime)).stepFor()); }
  catch { return { status: 'CHECKPOINT_FAILED', attempts: 0, failureReason: 'CHECKPOINT_UNAVAILABLE' }; }
}

/** Stage 4 supplies failed-gate evidence for draftHead. This workflow never publishes or clears the cloud gate. */
export async function runSonarEngineerWorkflow(input: SonarGateRepairInput, runtime: OmegaRuntime): Promise<EngineeringResult> {
  const options = { ...input, redactEvidence: (text: string) => redactOmegaCredential(runtime, input.redactEvidence?.(text) ?? text) };
  try { validateEngineerInput(options, options); }
  catch { return { status: 'INVALID_INPUT', attempts: 0, failureReason: 'INVALID_HANDOFF', cloudGateVerified: false }; }
  try {
    const progress = await journal(options, runtime);
    const raw = await progress.completed('stage-b', 0);
    const prior = input.attemptsUsed === 0 ? raw : await progress.completed('regression', input.attemptsUsed);
    if (prior?.observed.status !== (input.attemptsUsed === 0 ? 'CLEAN_UPGRADE' : 'REPAIRED')) throw new EngineerCheckpointError();
    return await runSonarGateRepairLoop({ ...options, requiredLockfile: raw?.observed.lockfile }, progress.stepFor(input.draftHead));
  } catch (error) {
    return error instanceof EngineerCheckpointError && error.recoveryRequired
      ? { status: 'RECOVERY_REQUIRED', attempts: 0, failureReason: 'MUTATION_UNCERTAIN', cloudGateVerified: false }
      : { status: 'CHECKPOINT_FAILED', attempts: 0, failureReason: 'CHECKPOINT_UNAVAILABLE', cloudGateVerified: false };
  }
}
