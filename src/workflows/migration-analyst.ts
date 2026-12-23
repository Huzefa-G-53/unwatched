import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decodeAnalystFailure } from '../contracts/analyst-diagnostics.js';
import type { AnalystFailureEvidence } from '../contracts/analyst-diagnostics.js';
import { baselineExecutionIncomplete, runStageA } from '../engine/stage-runner.js';
import { candidateCheckpoint } from '../execution-budget.js';
import { analystOperation, AnalystWorkflowFailure, checkpointFailure, isolationEligible } from './analyst-operation.js';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { JsonObject, ToolDefinition } from '@future-agi/omega-core';
import { parseMigrationPlan, parseProbeManifest, parseStageExperimentResult } from '../contracts/schemas.js';
import { isMochaProbeCommand } from '../engine/mocha-probe.js';
import { resolveSafeProbePath, verifyProbeLock } from '../engine/probe-lock.js';
import { getOmegaCheckpointFile, getOmegaToolJournal, measureOmegaUsage, omegaUsageObserver, parseTokenUsage } from '../integrations/omega-runtime.js';
import { baselineEvidenceNormalizer, analystRedactor, generateBehavioralProbe, MigrationAnalystError, probeExtensions, probeStem, runMigrationAnalysis, validateAnalystInputs } from '../agents/migration-analyst.js';
import type { AnalystEvidenceSummary, BehavioralProbeOptions, BehavioralProbeResult, MigrationAnalysisOptions } from '../agents/migration-analyst.js';
import { inside, isMissing, isSafeRelativePath, object, sha256 } from '../agents/analyst-safety.js';
import { stateDirectory } from '../integrations/state-files.js';
import { assertPinnedBaseline, cleanupFailedProbeFiles } from '../agents/probe-worktree.js';

export interface MigrationAnalystWorkflowOptions extends MigrationAnalysisOptions, Pick<BehavioralProbeOptions, 'baselineCommit' | 'stageAExecutor' | 'digestBaseline'> {
  /** Refuse to invoke a model when looking for an already-verified probe. */
  restoreOnly?: boolean;
  /** A previous admission cannot start a new lineage if its checkpoint is missing. */
  requireExistingRun?: boolean;
}
export interface MigrationAnalystWorkflowResult {
  plan: ReturnType<typeof parseMigrationPlan>;
  probe: BehavioralProbeResult;
  probeSkipDetail?: 'no-grounded-behavior';
}

const PLAN = 'impact-analysis';
const PROBE = 'behavioral-probe';
const skipped = ['deferred', 'no-testable-breaking-changes', 'unsupported-runner'] as const;

type ProbeArchiveContext = Pick<MigrationAnalystWorkflowOptions, 'runtime' | 'repo' | 'worktreePath'>;

async function archiveDirectory(options: ProbeArchiveContext): Promise<string> {
  const checkpoint = getOmegaCheckpointFile(options.runtime);
  if (!checkpoint || options.runtime.checkpointer.durability !== 'sync') throw new Error();
  const root = await realpath(options.worktreePath);
  const checkout = await realpath(options.repo.localPath);
  const checkpointDirectory = await realpath(dirname(checkpoint));
  if (relative(root, checkpointDirectory) === '' || inside(root, checkpointDirectory)
    || relative(checkout, checkpointDirectory) === '' || inside(checkout, checkpointDirectory)
    || relative(dirname(checkpoint), checkpointDirectory) !== '') throw new Error();
  const existing = await lstat(checkpoint).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  if (existing && (!existing.isFile() || existing.nlink !== 1)) throw new Error();
  const archive = join(checkpointDirectory, 'locked-probes');
  await mkdir(archive, { recursive: true });
  if (relative(archive, await realpath(archive)) !== '') throw new Error();
  return archive;
}

export async function verifyArchivedProbe(options: ProbeArchiveContext, manifest: ReturnType<typeof parseProbeManifest>, verifyLive = true): Promise<void> {
  await readExact(join(await archiveDirectory(options), manifest.probeSha256), manifest.probeSha256);
  if (verifyLive && !(await verifyProbeLock(options.worktreePath, manifest)).valid) throw new Error('Locked probe cannot be verified');
}

export async function restoreArchivedProbe(options: ProbeArchiveContext, manifest: ReturnType<typeof parseProbeManifest>) {
  const probe = parseProbeManifest(manifest, 'archived probe');
  if (!probe.probeFilePath.startsWith('.nightshift/probes/') || !isSafeRelativePath(probe.probeFilePath)) throw new Error('Invalid archived probe path');
  const bytes = await readExact(join(await archiveDirectory(options), probe.probeSha256), probe.probeSha256);
  const destination = join(options.worktreePath, probe.probeFilePath);
  await stateDirectory(dirname(destination), true);
  const handle = await open(destination, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
  await verifyArchivedProbe(options, probe);
}

async function readExact(path: string, digest: string): Promise<Buffer> {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 64_000) throw new Error();
  const bytes = await readFile(path);
  if (sha256(bytes) !== digest) throw new Error();
  return bytes;
}

async function retainProbe(root: string, archive: string, probe: Extract<BehavioralProbeResult, { status: 'passed' }>): Promise<void> {
  const { probeSha256, probeFilePath } = probe.probeManifest;
  const bytes = await readExact(resolveSafeProbePath(root, probeFilePath), probeSha256);
  const saved = join(archive, probeSha256);
  try { await readExact(saved, probeSha256); }
  catch (error) {
    if (!isMissing(error)) throw error;
    await atomicWrite(saved, bytes);
  }
  await chmod(saved, 0o400);
}

async function atomicWrite(path: string, bytes: string | Uint8Array): Promise<void> {
  const temp = join(dirname(path), `.pending-${randomUUID()}`);
  try {
    const handle = await open(temp, 'wx', 0o600);
    try { await handle.writeFile(bytes); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

function reservationStore(archive: string, thread: string, plan: ReturnType<typeof parseMigrationPlan>): NonNullable<BehavioralProbeOptions['probeProgress']> {
  const path = join(archive, `${thread}-${sha256(JSON.stringify(plan))}.json`);
  return {
    async load() {
      try {
        const entry = await lstat(path);
        if (!entry.isFile() || entry.nlink !== 1 || entry.size > 10_000) throw new Error();
        return JSON.parse(await readFile(path, 'utf8')) as unknown;
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw new MigrationAnalystError('CHECKPOINT_FAILED');
      }
    },
    async save(value) {
      try { await atomicWrite(path, JSON.stringify(value)); }
      catch { throw new MigrationAnalystError('CHECKPOINT_FAILED'); }
    },
  };
}

function workflowTool(name: string, execute: ToolDefinition['execute']): ToolDefinition {
  return { name, description: 'Run a deterministic NightShift workflow step.', inputSchema: { type: 'object' }, execute };
}

function probePayload(probe: BehavioralProbeResult): JsonObject {
  if (probe.status === 'skipped') return { ...probe };
  return { status: 'passed', probeManifest: { ...probe.probeManifest }, stageAResult: { ...probe.stageAResult },
    probeCommandArgs: [...probe.probeCommandArgs], normalizedOutput: probe.baseline.normalizedOutput, testCommand: probe.baseline.testCommand,
    ...(probe.baseline.suiteComparison ? { suiteComparison: { ...probe.baseline.suiteComparison } } : {}),
    ...(probe.baseline.existingTestCount === undefined ? {} : { existingTestCount: probe.baseline.existingTestCount }) };
}

async function restoreProbe(options: MigrationAnalystWorkflowOptions, archive: string, raw: unknown): Promise<BehavioralProbeResult> {
  const probe = object(raw);
  const reason = skipped.find((value) => value === probe?.reason);
  if (probe?.status === 'skipped' && reason) return { status: 'skipped', reason };
  if (!probe || probe.status !== 'passed') throw new Error();
  const manifest = parseProbeManifest(probe.probeManifest, 'ProbeManifest');
  const result = parseStageExperimentResult(probe.stageAResult);
  const args = probe.probeCommandArgs;
  if (manifest.idempotencyKey !== options.candidate.idempotencyKey || result.stage !== 'ORIGINAL' || result.classification !== 'BASELINE_PASS'
    || !result.existingTestsPassed || !result.probeTestsPassed || !Array.isArray(args)
    || !args.every((arg: unknown): arg is string => typeof arg === 'string') || typeof args[0] !== 'string'
    || args.at(-1) !== manifest.probeFilePath || probe.testCommand !== options.repo.testCommand || typeof probe.normalizedOutput !== 'string') throw new Error();
  await readExact(join(archive, manifest.probeSha256), manifest.probeSha256);
  if (!(await verifyProbeLock(options.worktreePath, manifest)).valid) throw new Error();
  const argv = [args[0], ...args.slice(1)] as const;
  const suite = object(probe.suiteComparison);
  const suiteComparison = typeof suite?.exact === 'string' && typeof suite.stable === 'string' &&
    [suite.exact, suite.stable].every(value => /^[a-f0-9]{64}$/.test(value)) ? { exact: suite.exact, stable: suite.stable } : undefined;
  if (probe.suiteComparison !== undefined && !suiteComparison) throw new Error();
  return { status: 'passed', probeManifest: manifest, stageAResult: result, probeCommandArgs: argv,
    baseline: { result, normalizedOutput: probe.normalizedOutput, testCommand: probe.testCommand, probeCommandArgs: argv, probeCaseNames: manifest.testCaseNames,
      ...(suiteComparison ? { suiteComparison } : {}),
      ...(isMochaProbeCommand(argv) ? { probeTestCaseNames: manifest.testCaseNames } : {}),
      normalizeEvidence: baselineEvidenceNormalizer(analystRedactor(options, options.releaseOptions?.githubToken), options.digestBaseline),
      ...(typeof probe.existingTestCount === 'number' && Number.isSafeInteger(probe.existingTestCount) && probe.existingTestCount >= 0
        ? { existingTestCount: probe.existingTestCount } : {}) } };
}

function toolContent(output: unknown): Record<string, unknown> | undefined {
  const envelope = object(output);
  return envelope?.ok === true ? object(envelope.content) : undefined;
}

async function verifyFailedOperation(options: MigrationAnalystWorkflowOptions, threadId: string, runId: string,
  impact: Record<string, unknown>, behavior: Record<string, unknown>, archive: string, evidence: AnalystFailureEvidence) {
  const { app, checkpointer } = options.runtime;
  const head = await app.getWorkflowState(threadId, { checkpointer });
  const stored = head && await checkpointer.store.get(head.runId);
  const final = stored?.run.checkpoints.at(-1);
  const lineage = final?.state.toolJournalRunId;
  const journal = getOmegaToolJournal(options.runtime);
  if (head?.status !== 'succeeded' || head.runId !== runId || stored?.run.status !== 'succeeded' || final?.phase !== 'finished' ||
    typeof lineage !== 'string' || !journal) throw checkpointFailure(evidence);
  const records = (await journal.list({ taskId: 'nightshift-workflows' })).filter(record => object(record.input)?.lineage === lineage);
  if (records.length !== 2 || !([[PLAN, impact], [PROBE, behavior]] as const).every(([node, content]) => {
    const record = records.find(entry => object(entry.input)?.nodeId === node && object(entry.input)?.workflowId === 'nightshift-migration-analyst');
    const saved = toolContent(stored.run.steps.find(step => step.nodeId === node)?.output);
    return record?.status === 'succeeded' && isDeepStrictEqual(record.result, content) && isDeepStrictEqual(saved, content);
  })) throw checkpointFailure(evidence);
  if ((await readdir(archive)).some(name => name.startsWith('.pending-'))) throw checkpointFailure(evidence);
  if (evidence.reservationStarted === false) {
    const plan = impact.plan === undefined ? undefined : parseMigrationPlan(impact.plan);
    if (plan && await reservationStore(archive, threadId, plan).load() !== undefined) throw checkpointFailure(evidence);
  }
}

/** The caller owns the target worktree exclusively for both steps. Its engineer must not have write access to the Omega state directory. */
export async function runMigrationAnalystWorkflow(options: MigrationAnalystWorkflowOptions): Promise<MigrationAnalystWorkflowResult> {
  const { repo, candidate } = validateAnalystInputs(options);
  const trackedFiles = await assertPinnedBaseline(options.worktreePath, options.baselineCommit).catch(() => { throw checkpointFailure(); });
  const redact = analystRedactor(options, options.releaseOptions?.githubToken);
  const threadId = `nightshift-analyst-${sha256(JSON.stringify([candidate, repo, options.baselineCommit, await realpath(options.worktreePath)]))}`;
  const { app, checkpointer } = options.runtime;
  let failure: AnalystFailureEvidence | undefined;
  // Return a bounded domain failure as data. Omega can durably complete the tool node without
  // recording a generic failed journal entry or ever re-executing a writer to recover its result.
  const guarded = (operation: typeof PLAN | typeof PROBE,
    execute: (input: unknown, trace: ReturnType<typeof analystOperation>, onEvidence: (value: AnalystEvidenceSummary) => void) => Promise<JsonObject>): ToolDefinition['execute'] => async input => {
    const trace = analystOperation(operation);
    let summary: AnalystEvidenceSummary | undefined;
    const onEvidence = (value: AnalystEvidenceSummary) => { summary = value; };
    let content: JsonObject;
    try { content = await trace.run(() => execute(input, trace, onEvidence)); }
    catch (error) {
      failure = trace.failure(error);
      if (operation === PROBE && failure.reservationStarted === true && isolationEligible(failure)) {
        try {
          await assertPinnedBaseline(options.worktreePath, options.baselineCommit);
          await cleanupFailedProbeFiles(options.worktreePath, probeStem(candidate.idempotencyKey), probeExtensions);
        } catch { /* Leave files intact so checkout verification escalates to recovery. */ }
      }
      content = { failure: { ...failure }, baselineCommit: options.baselineCommit };
    }
    // L1 emits only bounded summaries. Copy JSON data, omitting optional undefined fields,
    // and never let observer text change a plan, a failure classification, or writer evidence.
    if (!summary) return content;
    const serialized = JSON.stringify(summary);
    return serialized.length <= 4000 && redact(serialized) === serialized
      ? { ...content, evidence: JSON.parse(serialized) as JsonObject } : content;
  };
  try {
    const archive = await archiveDirectory(options);
    const workflow = defineWorkflow({ id: 'nightshift-migration-analyst', name: 'NightShift MigrationAnalyst', steps: [
      toolStep(PLAN, workflowTool('nightshift_analyze', guarded(PLAN, async (_input, _trace, onEvidence) => {
        candidateCheckpoint();
        const { value: plan, tokenUsage } = await measureOmegaUsage(() =>
          runMigrationAnalysis({ ...options, onEvidence, scanOptions: { ...options.scanOptions, trackedFiles } }));
        await assertPinnedBaseline(options.worktreePath, options.baselineCommit);
        return { plan: { ...plan }, baselineCommit: options.baselineCommit, ...(tokenUsage ? { tokenUsage: { ...tokenUsage } } : {}) };
      }))),
      toolStep(PROBE, workflowTool('nightshift_probe', guarded(PROBE, async (input, trace, onEvidence) => {
        const impact = toolContent(input);
        if (impact?.baselineCommit !== options.baselineCommit) throw new MigrationAnalystError('CHECKPOINT_FAILED');
        if (impact.failure !== undefined) return { baselineCommit: options.baselineCommit, skippedAfterImpactFailure: true };
        candidateCheckpoint();
        const plan = parseMigrationPlan(impact.plan);
        if (redact(JSON.stringify(plan)) !== JSON.stringify(plan)) throw new MigrationAnalystError('CHECKPOINT_FAILED');
        const reservation = reservationStore(archive, threadId, plan);
        const { value: probe, tokenUsage } = await measureOmegaUsage(() => generateBehavioralProbe({ ...options, plan, onEvidence,
          probeProgress: {
            async load() {
              trace.effects.reservationStarted = null;
              const saved = await reservation.load();
              trace.effects.reservationStarted = saved !== undefined;
              return saved;
            },
            async save(value) {
              trace.effects.reservationStarted = true;
              await reservation.save(value);
            },
          },
          stageAExecutor: async (...args) => {
            trace.effects.probeExecutionStarted = true;
            trace.effects.writerLaunched = true; // Entered the writer boundary; a thrown launch is not proof of no writer.
            trace.effects.terminationVerified = false;
            const result = await (options.stageAExecutor ?? runStageA)(...args);
            trace.effects.terminationVerified = !options.stageAExecutor && !baselineExecutionIncomplete(result);
            return result;
          },
          credentialValues: options.releaseOptions?.githubToken
          ? [...options.credentialValues ?? [], options.releaseOptions.githubToken] : [...options.credentialValues ?? []] }));
        if (probe.status === 'passed') await retainProbe(options.worktreePath, archive, probe);
        return { ...probePayload(probe), baselineCommit: options.baselineCommit, ...(tokenUsage ? { tokenUsage: { ...tokenUsage } } : {}) };
      }))),
    ] });
    const head = await app.getWorkflowState(threadId, { checkpointer });
    const stored = head ? await checkpointer.store.get(head.runId) : undefined;
    // Omega serializes a mid-run checkpoint as a failed record with a running marker.
    // The snapshot status distinguishes this from a terminal failure.
    if ((head && head.status !== 'running' && head.status !== 'succeeded') ||
      (options.requireExistingRun && !head) || (options.restoreOnly && stored?.run.status !== 'succeeded')) throw checkpointFailure();
    const run = stored?.run.status === 'succeeded' ? stored.run : await app.runWorkflow(workflow,
      { baselineCommit: options.baselineCommit }, { checkpointer, threadId });
    if (run.status !== 'succeeded') throw checkpointFailure(failure);
    const impact = toolContent(run.steps.find(({ nodeId }) => nodeId === PLAN)?.output);
    const behavior = toolContent(run.steps.find(({ nodeId }) => nodeId === PROBE)?.output);
    if (impact?.baselineCommit !== options.baselineCommit || behavior?.baselineCommit !== options.baselineCommit ||
      [impact, behavior].some(value => redact(JSON.stringify(value)) !== JSON.stringify(value))) throw checkpointFailure(failure);
    if (impact.failure !== undefined || behavior.failure !== undefined) {
      failure = decodeAnalystFailure(impact.failure ?? behavior.failure);
      if (failure.safelyIsolated || (impact.failure !== undefined ? failure.operation !== PLAN || behavior.skippedAfterImpactFailure !== true :
        failure.operation !== PROBE || parseMigrationPlan(impact.plan).idempotencyKey !== candidate.idempotencyKey)) throw checkpointFailure(failure);
      await verifyFailedOperation(options, threadId, run.id, impact, behavior, archive, failure);
    }
    const plan = failure ? undefined : parseMigrationPlan(impact.plan);
    if (plan && plan.idempotencyKey !== candidate.idempotencyKey) throw checkpointFailure();
    for (const receipt of [impact, behavior]) {
      const usage = parseTokenUsage(receipt?.tokenUsage);
      if (usage) omegaUsageObserver.getStore()?.(usage);
    }
    if (!plan && failure) throw new AnalystWorkflowFailure(failure, true);
    if (!plan) throw checkpointFailure();
    const probe = await restoreProbe(options, archive, behavior);
    const evidence = object(behavior.evidence);
    const groundedSkip = probe.status === 'skipped' && probe.reason === 'no-testable-breaking-changes' &&
      evidence?.phase === 'probe' && evidence.outcome === 'skipped' && evidence.reason === 'no-grounded-behavior';
    return { plan, probe, ...(groundedSkip ? { probeSkipDetail: 'no-grounded-behavior' } : {}) };
  } catch (error) {
    throw error instanceof AnalystWorkflowFailure ? error : checkpointFailure(failure);
  }
}
