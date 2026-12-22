import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { JsonObject, ToolDefinition } from '@future-agi/omega-core';
import { parseMigrationPlan, parseProbeManifest, parseStageExperimentResult } from '../contracts/schemas.js';
import { isMochaProbeCommand } from '../engine/mocha-probe.js';
import { resolveSafeProbePath, verifyProbeLock } from '../engine/probe-lock.js';
import { getOmegaCheckpointFile, measureOmegaUsage, omegaUsageObserver, parseTokenUsage } from '../integrations/omega-runtime.js';
import { baselineEvidenceNormalizer, analystRedactor, generateBehavioralProbe, MigrationAnalystError, runMigrationAnalysis, validateAnalystInputs } from '../agents/migration-analyst.js';
import type { BehavioralProbeOptions, BehavioralProbeResult, MigrationAnalysisOptions } from '../agents/migration-analyst.js';
import { inside, isMissing, isSafeRelativePath, object, sha256 } from '../agents/analyst-safety.js';
import { stateDirectory } from '../integrations/state-files.js';
import { assertPinnedBaseline } from '../agents/probe-worktree.js';

export interface MigrationAnalystWorkflowOptions extends MigrationAnalysisOptions, Pick<BehavioralProbeOptions, 'baselineCommit' | 'stageAExecutor' | 'digestBaseline'> {
  /** Refuse to invoke a model when looking for an already-verified probe. */
  restoreOnly?: boolean;
}
export interface MigrationAnalystWorkflowResult { plan: ReturnType<typeof parseMigrationPlan>; probe: BehavioralProbeResult }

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

/** The caller owns the target worktree exclusively for both steps. Its engineer must not have write access to the Omega state directory. */
export async function runMigrationAnalystWorkflow(options: MigrationAnalystWorkflowOptions): Promise<MigrationAnalystWorkflowResult> {
  const { repo, candidate } = validateAnalystInputs(options);
  const trackedFiles = await assertPinnedBaseline(options.worktreePath, options.baselineCommit);
  const redact = analystRedactor(options, options.releaseOptions?.githubToken);
  const threadId = `nightshift-analyst-${sha256(JSON.stringify([candidate, repo, options.baselineCommit, await realpath(options.worktreePath)]))}`;
  const { app, checkpointer } = options.runtime;
  let failure: MigrationAnalystError | undefined;
  const guarded = (execute: ToolDefinition['execute']): ToolDefinition['execute'] => async (input, context) => {
    try { return await execute(input, context); }
    catch (error) {
      failure = error instanceof MigrationAnalystError ? error : new MigrationAnalystError('CHECKPOINT_FAILED');
      throw failure;
    }
  };
  try {
    const archive = await archiveDirectory(options);
    const workflow = defineWorkflow({ id: 'nightshift-migration-analyst', name: 'NightShift MigrationAnalyst', steps: [
      toolStep(PLAN, workflowTool('nightshift_analyze', guarded(async () => {
        const { value: plan, tokenUsage } = await measureOmegaUsage(() =>
          runMigrationAnalysis({ ...options, scanOptions: { ...options.scanOptions, trackedFiles } }));
        await assertPinnedBaseline(options.worktreePath, options.baselineCommit);
        return { plan: { ...plan }, baselineCommit: options.baselineCommit, ...(tokenUsage ? { tokenUsage: { ...tokenUsage } } : {}) };
      }))),
      toolStep(PROBE, workflowTool('nightshift_probe', guarded(async (input) => {
        const impact = toolContent(input);
        const plan = parseMigrationPlan(impact?.plan);
        if (impact?.baselineCommit !== options.baselineCommit || redact(JSON.stringify(plan)) !== JSON.stringify(plan)) throw new Error();
        const { value: probe, tokenUsage } = await measureOmegaUsage(() => generateBehavioralProbe({ ...options, plan, probeProgress: reservationStore(archive, threadId, plan),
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
    if (head?.status === 'failed' || head?.status === 'refused') throw new MigrationAnalystError('CHECKPOINT_FAILED');
    if (options.restoreOnly && stored?.run.status !== 'succeeded') throw new MigrationAnalystError('CHECKPOINT_FAILED');
    const run = stored?.run.status === 'succeeded' ? stored.run : await app.runWorkflow(workflow,
      { baselineCommit: options.baselineCommit }, { checkpointer, threadId, ...(options.signal ? { signal: options.signal } : {}) });
    if (run.status !== 'succeeded') throw failure ?? new MigrationAnalystError('CHECKPOINT_FAILED');
    const impact = toolContent(run.steps.find(({ nodeId }) => nodeId === PLAN)?.output);
    const behavior = toolContent(run.steps.find(({ nodeId }) => nodeId === PROBE)?.output);
    const plan = parseMigrationPlan(impact?.plan);
    if (plan.idempotencyKey !== candidate.idempotencyKey || impact?.baselineCommit !== options.baselineCommit
      || behavior?.baselineCommit !== options.baselineCommit || [impact, behavior].some((value) => redact(JSON.stringify(value)) !== JSON.stringify(value))) throw new Error();
    const probe = await restoreProbe(options, archive, behavior);
    for (const receipt of [impact, behavior]) {
      const usage = parseTokenUsage(receipt?.tokenUsage);
      if (usage) omegaUsageObserver.getStore()?.(usage);
    }
    return { plan, probe };
  } catch (error) {
    throw error instanceof MigrationAnalystError ? error : new MigrationAnalystError('CHECKPOINT_FAILED');
  }
}
