import { lstat, realpath } from 'node:fs/promises';
import { isMissing } from '../agents/analyst-safety.js';
import { decodeAnalystFailure, decodeAnalystDeferReason } from '../contracts/analyst-diagnostics.js';
import { AnalystWorkflowFailure, isolationEligible } from './analyst-operation.js';
import { dirname, join, relative, resolve } from 'node:path';
import { isCommit, inside, object, sha256 } from '../agents/analyst-safety.js';
import { assertInitialCheckout, authorizeWorktree, effectiveLockfile, engineerGit } from '../agents/engineer-audit.js';
import { installedDependencyFingerprint } from '../agents/repair-execution-inputs.js';
import type { MigrationEngineeringInput } from '../agents/migration-engineer.js';
import { reviewRedactor } from '../agents/reviewer-context.js';
import { MAX_RETRIES, parseTargetRepoConfig, parseUpgradeCandidate, WIP_CAP } from '../contracts/schemas.js';
import type { TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { passed, runStageCommand } from '../engine/stage-command.js';
import { upgradeDifference, upgradeKey } from '../engine/upgrade-identity.js';
import { acquirePinnedWorktree, pinnedWorktreePath, removePinnedWorktree, worktreeFailure } from '../engine/worktree-manager.js';
import type { ManagedWorktree, PinnedWorktreeInput } from '../engine/worktree-manager.js';
import { createGitHubPrClient, validateGitHubRepository } from '../integrations/github-pr.js';
import type { GitHubRepository } from '../integrations/github-pr.js';
import { getOmegaCheckpointFile } from '../integrations/omega-runtime.js';
import { createSonarQubeClient, redactSonarQubeCredential } from '../integrations/sonarqube-client.js';
import { resolveSonarPolling } from '../integrations/sonarqube-pr-poller.js';
import type { SonarPrPollOptions } from '../integrations/sonarqube-pr-poller.js';
import { assertStateContainsNoCredentials, stateDirectory } from '../integrations/state-files.js';
import type { Journal } from '../runs/journal.js';
import { runIndependentDiagnosisWorkflow, runIndependentReviewWorkflow } from './independent-reviewer.js';
import { shiftEvents } from '../runs/shift-logger.js';
import { restoreArchivedProbe } from './migration-analyst.js';
import type { MigrationAnalystWorkflowOptions } from './migration-analyst.js';
import { runMigrationEngineerWorkflow } from './migration-engineer.js';
import { runPrLifecycleWorkflow } from './pr-lifecycle.js';
import type { PrLifecycleInput } from './pr-lifecycle.js';
import { commitVerifiedTree, defaultLifecycleGit, previewTree, revision } from './pr-lifecycle-git.js';
import { canonicalTimestamp, checkUpgradeMemory, memoryStatuses, recordUpgradeMemory } from './upgrade-memory.js';
import type { UpgradeMemoryOptions } from './upgrade-memory.js';
import { engineeringReceipt, lifecycleReceipt, reviewReceipt } from './upgrade-outcome.js';
import type { UpgradePipelineResult } from './upgrade-outcome.js';
import { analyze, digest, engineeredSuccess, fingerprint, json, restoreAnalyst, restoreEngineer, terminalEngineering, verifyAnalysis } from './upgrade-pipeline-stages.js';
import type { EngineerHandoff } from './upgrade-pipeline-stages.js';
import { UpgradeRecoveryRequired, upgradeReceipts } from './upgrade-receipts.js';
import type { UpgradePhase, UpgradeReceipts } from './upgrade-receipts.js';

export { toUpgradeReportEntry } from './upgrade-outcome.js';
export type { UpgradePipelineResult, UpgradePipelineStatus } from './upgrade-outcome.js';
export type { UpgradePhase } from './upgrade-receipts.js';

import { CANDIDATE_BUDGET_MS, candidateBudget, candidateCheckpoint, createCandidateBudget, ExecutionStopped } from '../execution-budget.js';

export interface UpgradePipelineInput extends Pick<PrLifecycleInput, 'runtime' | 'omegaRunner' | 'tirionExecutor' | 'gitOps' | 'wipCap' | 'shiftPullRequests' | 'credentialValues' | 'sonarServerName'> {
  runId: string;
  repo: TargetRepoConfig;
  candidate: UpgradeCandidate;
  baseRef: string;
  maxRetries: number;
  publishPr?: boolean;
  ignoreMemory?: boolean;
  keepWorktreeOnExit?: boolean;
  worktreeRoot?: string;
  memory?: UpgradeMemoryOptions;
  journal?: Journal;
  installer?: MigrationEngineeringInput['installer'];
  baselineInstaller?: MigrationEngineeringInput['installer'];
  confirmWriterTreeStopped?: MigrationEngineeringInput['confirmWriterTreeStopped'];
  fetchImpl?: typeof fetch;
  /** Anonymous upstream research only; never changes publishPr. */
  publicReleaseResearch?: boolean;
  githubClient?: PrLifecycleInput['githubClient'];
  sonarClient?: PrLifecycleInput['sonarClient'] & Partial<Pick<ReturnType<typeof createSonarQubeClient>, 'getProjectMeasures'>>;
  managedRepositories?: readonly GitHubRepository[];
  githubToken?: string;
  sonarToken?: string;
  sonarOrganization?: string;
  polling?: PrLifecycleInput['polling'];
  sleep?: SonarPrPollOptions['sleep'];
  now?: () => number;
  signal?: AbortSignal;
  /** Limits new admissions only; a stored deadline always wins on resume. */
  candidateBudgetMs?: number;
  candidateClock?: () => number;
  /** Notification after the synchronous receipt is readable from storage. */
  afterPhase?: (phase: UpgradePhase) => void | Promise<void>;
}

function validate(input: UpgradePipelineInput) {
  const repo = parseTargetRepoConfig(input.repo, 'repo');
  const candidate = parseUpgradeCandidate(input.candidate, 'candidate');
  const difference = upgradeDifference(candidate.currentVersion, candidate.targetVersion);
  if (typeof input.runId !== 'string' || !/^[A-Za-z0-9_.-]{1,120}$/.test(input.runId) || input.runId === '.' || input.runId === '..' ||
    !isCommit(input.baseRef) || !Number.isInteger(input.maxRetries) || input.maxRetries < 0 || input.maxRetries > MAX_RETRIES ||
    candidate.repoId !== repo.id || !difference || candidate.idempotencyKey !== upgradeKey(repo.id, candidate.packageName, candidate.targetVersion)) {
    throw new Error('Invalid upgrade pipeline input');
  }
  if (input.wipCap !== undefined && (!Number.isInteger(input.wipCap) || input.wipCap < 1 || input.wipCap > WIP_CAP)) throw new Error('Invalid WIP limit');
  if (input.journal && input.journal.runId !== input.runId) throw new Error('Journal run does not match upgrade');
  return { repo, candidate };
}

export function upgradePublishingTarget(repo: TargetRepoConfig): GitHubRepository {
  const url = new URL(repo.repoUrl);
  const [owner, name, ...rest] = url.pathname.slice(1).replace(/\/$/, '').split('/');
  if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash || !owner || !name || rest.length || repo.baseBranch !== 'main') {
    throw new Error('Invalid publishing target');
  }
  const result = { owner, repo: name.replace(/\.git$/, '') };
  validateGitHubRepository(result);
  return result;
}

function publication(input: UpgradePipelineInput, repo: TargetRepoConfig) {
  if (input.publishPr === false) return undefined;
  const repository = upgradePublishingTarget(repo);
  const managedRepositories = input.managedRepositories ?? [repository];
  managedRepositories.forEach(validateGitHubRepository);
  const makeClients = () => {
    const fetchOptions = input.fetchImpl ? { fetchImpl: input.fetchImpl } : {};
    const githubClient = input.githubClient ?? createGitHubPrClient({ token: input.githubToken ?? process.env.GITHUB_TOKEN ?? '', ...fetchOptions });
    const sonarClient = input.sonarClient ?? createSonarQubeClient({ token: input.sonarToken ?? process.env.SONAR_TOKEN ?? '',
      organization: input.sonarOrganization ?? process.env.SONAR_ORG ?? '', ...fetchOptions });
    return { githubClient, sonarClient };
  };
  let clients: ReturnType<typeof makeClients> | undefined;
  return { managedRepositories, clients: () => clients ??= makeClients() };
}

interface Context {
  input: UpgradePipelineInput;
  pinned: PinnedWorktreeInput;
  legacyPinned: PinnedWorktreeInput;
  receipts: UpgradeReceipts;
  publishing: ReturnType<typeof publication>;
  memory: UpgradeMemoryOptions;
  base: UpgradePipelineResult;
  credentials: string[];
}

async function context(input: UpgradePipelineInput): Promise<Context> {
  const { repo, candidate } = validate(input);
  const checkout = await realpath(repo.localPath);
  const [source, baseline] = await Promise.all([
    engineerGit(checkout, 'rev-parse', '--show-toplevel'),
    engineerGit(checkout, 'rev-parse', '--verify', '--end-of-options', `${input.baseRef}^{commit}`),
  ]);
  if (relative(checkout, await realpath(source.trimEnd())) || baseline.trim() !== input.baseRef) throw new Error('Invalid pinned repository or commit');
  const file = getOmegaCheckpointFile(input.runtime);
  if (!file) throw new UpgradeRecoveryRequired();
  const parent = input.worktreeRoot ?? '.worktrees/targets';
  const id = JSON.stringify([input.runId, candidate.idempotencyKey]);
  const binding = sha256(JSON.stringify([id, repo, checkout, candidate, input.baseRef, input.maxRetries, input.publishPr !== false,
    input.keepWorktreeOnExit === true, resolve(parent), input.wipCap ?? WIP_CAP, input.managedRepositories ?? null, input.sonarServerName ?? null,
    input.polling?.timeoutMs ?? null, input.polling?.pollIntervalMs ?? null, input.memory?.root ?? null]));
  if (parent.split(/[/\\]/).includes('..')) throw new Error('Worktree root contains traversal');
  const legacyPinned = { repo, candidate, worktreeRoot: resolve(parent, sha256(id)), baseRef: input.baseRef, owner: binding };
  const pinned: PinnedWorktreeInput = { ...legacyPinned, worktreeRoot: resolve(parent), layout: 'compact-v1' };
  const targetPaths = [pinnedWorktreePath(pinned), pinnedWorktreePath(legacyPinned)];
  const memoryRoot = input.memory?.root ?? join(dirname(dirname(file)), 'upgrade-memory');
  for (const root of [dirname(file), resolve(memoryRoot)]) {
    if ([checkout, ...targetPaths].some(path => !relative(path, root) || inside(path, root))) throw new Error('State inside target checkout');
  }
  if (!input.memory?.store) await stateDirectory(memoryRoot, true);
  const recordedAt = new Date((input.now ?? Date.now)()).toISOString();
  const base: UpgradePipelineResult = { runId: input.runId, candidate, repoName: repo.name, baseRef: input.baseRef, recordedAt,
    status: 'RECOVERY_REQUIRED', attemptsUsed: 0, headSha: null };
  const credentials = [...input.credentialValues ?? [], input.githubToken, input.sonarToken,
    process.env.GITHUB_TOKEN, process.env.SONAR_TOKEN, process.env.NIGHTSHIFT_LLM_API_KEY, process.env.OPENAI_API_KEY, process.env.OMNIROUTE_API_KEY].filter((v): v is string => Boolean(v));
  assertStateContainsNoCredentials(JSON.stringify(base), credentials);
  const protectedPaths = [checkout, ...targetPaths];
  const receipts = await upgradeReceipts(input.runtime, protectedPaths, id, binding, credentials, async phase => {
    if (phase !== 'PUBLICATION_STARTED' && phase !== 'ENGINEERING_STARTED' && phase !== 'BASELINE_PREPARED') await input.journal?.appendUpgradeMilestone(phase, protectedPaths);
    await input.afterPhase?.(phase);
  });
  return { input, pinned, legacyPinned, receipts,
    publishing: publication(input, repo), memory: { root: memoryRoot, ...(input.now ? { now: input.now } : {}), ...input.memory }, base, credentials };
}

function memoryIdentity(ctx: Context) {
  const { idempotencyKey, packageName, currentVersion, targetVersion, repoId } = ctx.pinned.candidate;
  return { repoKey: repoId, idempotencyKey, packageName, currentVersion, targetVersion };
}

async function worktree(ctx: Context): Promise<ManagedWorktree> {
  const ready = await ctx.receipts.read('WORKTREE_READY');
  if (!ready && !await ctx.receipts.read('WORKTREE_STARTED')) {
    await ctx.receipts.write('WORKTREE_STARTED', { layout: 'compact-v1' });
  }
  let entry: ManagedWorktree;
  let initial: string | undefined;
  try {
    entry = await acquirePinnedWorktree(ctx.pinned, ready !== undefined);
    const { worktreePath, branchName } = entry;
    await authorizeWorktree(worktreePath, ctx.pinned.repo, ctx.pinned.baseRef);
    if (ready) {
      if (ready.branch !== branchName || !digest(ready.fingerprint)) throw new UpgradeRecoveryRequired();
    } else {
      const { head } = await revision(worktreePath, branchName);
      if (head !== ctx.pinned.baseRef) throw new UpgradeRecoveryRequired();
      await assertInitialCheckout(worktreePath, head);
      initial = await fingerprint(worktreePath);
    }
  } catch (error) {
    if (error instanceof ExecutionStopped) throw error;
    const reason = worktreeFailure(error);
    ctx.base.worktreeFailure = reason;
    // Keep the original checkout error even if the next observation is partial creation.
    if (!await ctx.receipts.read('WORKTREE_ACQUISITION_FAILED')) await ctx.receipts.write('WORKTREE_ACQUISITION_FAILED', { reason });
    throw new UpgradeRecoveryRequired();
  }
  if (initial) await ctx.receipts.write('WORKTREE_READY', { branch: entry.branchName, fingerprint: initial, startedAt: ctx.base.recordedAt });
  return entry;
}

function hasAnalystMethods(client: UpgradePipelineInput['sonarClient']): client is NonNullable<MigrationAnalystWorkflowOptions['sonarClient']> & NonNullable<UpgradePipelineInput['sonarClient']> {
  return typeof client?.getProjectMeasures === 'function';
}

function analystOptions(ctx: Context, entry: ManagedWorktree): MigrationAnalystWorkflowOptions {
  const { input, pinned, credentials } = ctx;
  const githubToken = input.githubToken ?? process.env.GITHUB_TOKEN;
  const { sonarClient, githubClient } = ctx.publishing?.clients() ?? {};
  return { runtime: input.runtime, repo: pinned.repo, candidate: pinned.candidate, worktreePath: entry.worktreePath,
    baselineCommit: pinned.baseRef, digestBaseline: true, credentialValues: credentials,
    ...(input.omegaRunner ? { runner: input.omegaRunner } : {}),
    redactEvidence: text => redactSonarQubeCredential(sonarClient ?? input.sonarClient, (githubClient ?? input.githubClient)?.redact(text) ?? text),
    ...(hasAnalystMethods(sonarClient) ? { sonarClient } : {}),
    ...(input.publishPr === false ? { sonarDisabled: true } : {}),
    releaseOptions: { ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.publishPr === false ? { access: input.publicReleaseResearch ? 'public' : 'registry-fixture' }
        : githubToken ? { githubToken } : {}) } };
}

async function prepareBaseline(ctx: Context, path: string): Promise<string | undefined> {
  if (await ctx.receipts.read('BASELINE_PREPARED')) return;
  const ready = await ctx.receipts.read('WORKTREE_READY');
  const expected = await fingerprint(path);
  if (expected !== ready?.fingerprint || await ctx.receipts.read('BASELINE_PREPARATION_STARTED')) throw new UpgradeRecoveryRequired();
  const install = ctx.input.baselineInstaller;
  if (!install && !await effectiveLockfile(path)) return expected;
  // Do not replay an install that may have left an unverified writer or partial dependencies.
  await ctx.receipts.write('BASELINE_PREPARATION_STARTED', {});
  const result = await (install ? install(path) : runStageCommand(path, ['npm', 'ci', '--ignore-scripts'], 300_000, true))
    .catch(() => { throw new UpgradeRecoveryRequired(); });
  const stop = candidateBudget.getStore()?.stop();
  if (stop) {
    const unchanged = await candidateBudget.run(undefined, () => fingerprint(path)) === expected;
    if (!unchanged || result.signal || (!result.timedOut && !Number.isSafeInteger(result.exitCode))) throw new UpgradeRecoveryRequired();
    if (stop.reason !== 'CANDIDATE_TIMEOUT') throw new UpgradeRecoveryRequired();
    await ctx.receipts.write('BASELINE_PREPARATION_STOPPED', { confirmed: true });
    throw stop;
  }
  if (await fingerprint(path) !== expected || result.timedOut || result.signal || !Number.isSafeInteger(result.exitCode)) {
    throw new UpgradeRecoveryRequired();
  }
  if (!passed(result)) return expected;
  await ctx.receipts.write('BASELINE_PREPARED', {});
}

async function verifiedAnalystCheckout(ctx: Context, path: string, branch: string, expected: unknown): Promise<boolean> {
  const { receipts, pinned } = ctx;
  const ready = await receipts.read('WORKTREE_READY');
  const started = await receipts.read('ANALYST_STARTED');
  const dependencies = started?.dependencies;
  if (started?.artifactFree !== true || started.branch !== branch || ready?.branch !== branch || !digest(expected) || ready.fingerprint !== expected ||
    started.fingerprint !== expected || started.baseRef !== pinned.baseRef || !(dependencies === 'absent' || digest(dependencies))) return false;
  for (const phase of ['ENGINEERING_STARTED', 'ENGINEER_COMPLETED', 'PUBLICATION_STARTED', 'PR_LIFECYCLE_COMPLETED', 'ANALYST_COMPLETED', 'ANALYST_SUITE_STARTED'] as const) {
    if (await receipts.read(phase)) return false;
  }
  await authorizeWorktree(path, pinned.repo, pinned.baseRef);
  return (await revision(path, branch)).head === pinned.baseRef && await fingerprint(path) === expected &&
    await installedDependencyFingerprint(path) === dependencies && await noAnalystArtifacts(path);
}

async function noAnalystArtifacts(path: string): Promise<boolean> {
  // Unlike the ordinary checkout fingerprint, this proof doesn't exempt ignored generated files.
  if (await engineerGit(path, 'ls-files', '--others', '-z', '--', '.', ':(exclude)node_modules')) return false;
  const state = await lstat(join(path, '.nightshift')).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  if (!state) return true;
  if (!state.isDirectory() || state.isSymbolicLink()) return false;
  return !await lstat(join(path, '.nightshift', 'probes')).catch((error: unknown) => { if (!isMissing(error)) throw error; });
}

async function analyst(ctx: Context, entry: ManagedWorktree, options: MigrationAnalystWorkflowOptions) {
  const saved = await ctx.receipts.read('ANALYST_COMPLETED');
  if (saved) return { handoff: await restoreAnalyst(saved, options), expected: saved.fingerprint };
  const failed = await prepareBaseline(ctx, entry.worktreePath);
  if (failed) return { handoff: { status: 'BASELINE_PREPARATION_FAILED' as const }, expected: failed };
  const ready = await ctx.receipts.read('WORKTREE_READY');
  candidateCheckpoint();
  const { worktreePath, branchName } = entry;
  const started = await ctx.receipts.read('ANALYST_STARTED');
  const restoreOnly = await fingerprint(worktreePath) !== ready?.fingerprint;
  if (!started) {
    const dependencies = restoreOnly ? null : await installedDependencyFingerprint(worktreePath) ?? null;
    const artifactFree = !restoreOnly && await noAnalystArtifacts(worktreePath).catch(() => false);
    candidateCheckpoint();
    await ctx.receipts.write('ANALYST_STARTED', json({ dependencies, artifactFree, branch: branchName, baseRef: ctx.pinned.baseRef, fingerprint: ready?.fingerprint }));
  }
  const handoff = await analyze({ ...options, restoreOnly, requireExistingRun: Boolean(started) }, async () => {
    // The suite-only fallback also executes repository code. A crash before its
    // handoff leaves no proof that its writer settled; don't execute it again.
    if (await ctx.receipts.read('ANALYST_SUITE_STARTED')) throw new UpgradeRecoveryRequired();
    candidateCheckpoint();
    await ctx.receipts.write('ANALYST_SUITE_STARTED', {});
  }).catch(async (error: unknown) => {
    if (!(error instanceof AnalystWorkflowFailure)) throw error;
    ctx.base.analystFailure = error.evidence;
    if (!error.durable || !isolationEligible(error.evidence) || restoreOnly ||
      !await candidateBudget.run(undefined, () => verifiedAnalystCheckout(ctx, worktreePath, branchName, ready?.fingerprint)).catch(() => false)) {
      throw new UpgradeRecoveryRequired();
    }
    const status = error.evidence.stop === 'CANDIDATE_TIMEOUT' ? 'CANDIDATE_TIMEOUT' : 'ANALYST_FAILED';
    return { status, analystFailure: { ...error.evidence, safelyIsolated: true } } as const;
  });
  if (handoff.status === 'ANALYST_FAILED' || handoff.status === 'CANDIDATE_TIMEOUT') return { handoff, expected: ready?.fingerprint };
  const probe = handoff.status === 'BASELINE_PASS' ? handoff.probe : undefined;
  if (await fingerprint(entry.worktreePath, probe, false) !== ready?.fingerprint) throw new UpgradeRecoveryRequired();
  const expected = await fingerprint(entry.worktreePath, probe);
  await ctx.receipts.write('ANALYST_COMPLETED', json({ ...handoff, fingerprint: expected }));
  return { handoff, expected };
}

async function validateIsolatedSetup(ctx: Context, input: MigrationEngineeringInput, dependencies: unknown) {
  if (await ctx.receipts.read('PUBLICATION_STARTED') || typeof dependencies !== 'string' ||
    await installedDependencyFingerprint(input.worktreePath) !== dependencies || !input.verifyRecoveryArchive) throw new UpgradeRecoveryRequired();
  await input.verifyRecoveryArchive().catch(() => { throw new UpgradeRecoveryRequired(); });
}

async function engineer(ctx: Context, input: MigrationEngineeringInput, options: MigrationAnalystWorkflowOptions, expected: unknown): Promise<EngineerHandoff> {
  const saved = await ctx.receipts.read('ENGINEER_COMPLETED');
  if (saved) {
    const recovered = restoreEngineer(saved, input.maxRetries);
    if (recovered.engineering.diagnostics) ctx.base.engineeringDiagnostics = recovered.engineering.diagnostics;
    if (recovered.engineering.status === 'REPAIR_SETUP_ISOLATED') {
      await validateIsolatedSetup(ctx, input, recovered.engineering.unchangedSetupDependencies);
    }
    if (recovered.engineering.status === 'CHEAT_ABORT') {
      await verifyAnalysis(options, input.probeManifest, false).catch(() => { throw new UpgradeRecoveryRequired(); });
    }
    return recovered;
  }
  const started = await ctx.receipts.read('ENGINEERING_STARTED');
  await verifyAnalysis(options, input.probeManifest, !started).catch(() => { throw new UpgradeRecoveryRequired(); });
  if (!started) {
    if (await fingerprint(input.worktreePath, input.probeManifest) !== expected) throw new UpgradeRecoveryRequired();
    await ctx.receipts.write('ENGINEERING_STARTED', {});
  }
  const observed = await runMigrationEngineerWorkflow(input, ctx.input.runtime);
  if (observed.diagnostics) ctx.base.engineeringDiagnostics = observed.diagnostics;
  if (observed.status === 'REPAIR_SETUP_ISOLATED') await validateIsolatedSetup(ctx, input, observed.unchangedSetupDependencies);
  const expectedTreeCheckout = observed.checkoutBinding;
  if (!terminalEngineering(observed.status) || !digest(expectedTreeCheckout) || expectedTreeCheckout !== await fingerprint(input.worktreePath)) {
    throw new UpgradeRecoveryRequired();
  }
  const engineering = engineeringReceipt(observed);
  const checkpoint = getOmegaCheckpointFile(ctx.input.runtime);
  if (!checkpoint) throw new UpgradeRecoveryRequired();
  const tree = engineeredSuccess(engineering) ? await previewTree(input.worktreePath, dirname(checkpoint), input.probeManifest) : undefined;
  if (expectedTreeCheckout !== await fingerprint(input.worktreePath)) throw new UpgradeRecoveryRequired();
  const result = { engineering, fingerprint: expectedTreeCheckout, ...(tree ? { tree } : {}) };
  await ctx.receipts.write('ENGINEER_COMPLETED', json(result));
  return result;
}

async function recordPublication(ctx: Context, entry: ManagedWorktree, input: MigrationEngineeringInput, handoff: EngineerHandoff):
  Promise<{ outcome: Partial<UpgradePipelineResult>; expected: string | undefined }> {
  const { worktreePath, branchName } = entry;
  const { tree, engineering } = handoff;
  if (!tree) throw new UpgradeRecoveryRequired();
  const polling = ctx.publishing ? resolveSonarPolling(ctx.input.polling) : undefined;
  if (!await ctx.receipts.read('PUBLICATION_STARTED')) {
    if (handoff.fingerprint !== await fingerprint(worktreePath)) throw new UpgradeRecoveryRequired();
    await ctx.receipts.write('PUBLICATION_STARTED', {});
  }
  const options = ctx.input;
  const stageBinding = { kind: 'tree' as const, sha: tree, ...(input.probeManifest ? { probeSha256: input.probeManifest.probeSha256 } : {}) };
  if (ctx.publishing) {
    const result = await runPrLifecycleWorkflow({ ...input, ...ctx.publishing.clients(), runtime: options.runtime, engineering, stageBinding, initialFingerprint: handoff.fingerprint,
      ...(ctx.input.baselineInstaller ? { cleanInstaller: ctx.input.baselineInstaller } : {}),
      baselineTestCount: input.baseline.existingTestCount ?? null, candidateTestCount: engineering.candidateTestCount ?? null,
      managedRepositories: ctx.publishing.managedRepositories,
      ...(options.shiftPullRequests ? { shiftPullRequests: options.shiftPullRequests } : {}),
      polling: { ...(options.now ? { now: options.now } : {}), ...(options.sleep ? { sleep: options.sleep } : {}), ...options.polling, ...polling },
      ...(options.wipCap !== undefined ? { wipCap: options.wipCap } : {}), ...(options.gitOps ? { gitOps: options.gitOps } : {}),
      ...(options.tirionExecutor ? { tirionExecutor: options.tirionExecutor } : {}), ...(options.omegaRunner ? { omegaRunner: options.omegaRunner } : {}) });
    return { outcome: lifecycleReceipt(result), expected: result.checkoutBinding };
  }
  const local = await revision(worktreePath, branchName);
  if (local.head === input.baseRef && await fingerprint(worktreePath) !== handoff.fingerprint) throw new UpgradeRecoveryRequired();
  const { head } = await commitVerifiedTree(worktreePath, branchName, input.baseRef, tree, defaultLifecycleGit, input.probeManifest, input.baseRef);
  const expected = await fingerprint(worktreePath);
  const review = await runIndependentReviewWorkflow({ ...input, ...reviewEvidence(ctx, input, handoff), stageBinding,
    headSha: head, requireSonarGateOk: false, baselineTestCount: input.baseline.existingTestCount ?? null,
    candidateTestCount: engineering.candidateTestCount ?? null });
  const stopped = candidateBudget.getStore()?.stop();
  const status = stopped?.reason ?? (review.blockingCodes.includes('MODEL_TIMEOUT') ? 'REVIEW_TIMEOUT' : undefined);
  return { outcome: { ...(status ? { status } : {}), headSha: head, review: { ...reviewReceipt(review), canPromoteToReady: false } }, expected };
}

function reviewEvidence(ctx: Context, input: MigrationEngineeringInput, handoff: EngineerHandoff) {
  const { stageBResult, stageCResult, lastStageCResult } = handoff.engineering;
  const repaired = stageCResult ?? lastStageCResult;
  return { runtime: ctx.input.runtime, stageAResult: input.baseline.result,
    ...(stageBResult ? { stageBResult } : {}), ...(repaired ? { stageCResult: repaired } : {}),
    ...(ctx.input.omegaRunner ? { runner: ctx.input.omegaRunner } : {}) };
}

async function diagnose(ctx: Context, input: MigrationEngineeringInput, handoff: EngineerHandoff) {
  const prior = await ctx.receipts.read('DIAGNOSIS_COMPLETED');
  if (prior) return prior as unknown as NonNullable<UpgradePipelineResult['diagnosis']>;
  const retry = handoff.engineering.attempts > 0 ? await ctx.receipts.read(`RETRY_DIAGNOSIS-${handoff.engineering.attempts}`) : undefined;
  if (retry && (retry.recommendation === 'DEFER_UPGRADE' || retry.recommendation === 'ESCALATE_HUMAN')) {
    const { rootCauseCategory, recommendation, llmInvoked } = retry;
    if (typeof rootCauseCategory !== 'string' || typeof llmInvoked !== 'boolean') throw new UpgradeRecoveryRequired();
    const outcome = { rootCauseCategory, recommendation, llmInvoked };
    await ctx.receipts.write('DIAGNOSIS_COMPLETED', outcome);
    return outcome as NonNullable<UpgradePipelineResult['diagnosis']>;
  }
  const { rootCauseCategory, recommendation, llmInvoked } = await runIndependentDiagnosisWorkflow({ ...input, ...reviewEvidence(ctx, input, handoff),
    failureCodes: [handoff.engineering.status, ...(handoff.engineering.failureReason ? [handoff.engineering.failureReason] : [])] });
  const result = { rootCauseCategory, recommendation, llmInvoked };
  await ctx.receipts.write('DIAGNOSIS_COMPLETED', result);
  return result;
}

const completedStatuses = [...memoryStatuses, 'BASELINE_FAIL', 'BASELINE_PREPARATION_FAILED', 'CANDIDATE_TIMEOUT', 'REVIEW_TIMEOUT', 'REMOTE_READ_FAILED', 'DEFERRED_UNEXPLAINED_OUTPUT', 'REPAIR_SETUP_ISOLATED', 'REPAIR_QUARANTINED', 'ANALYST_FAILED'] as const;

async function finish(ctx: Context, saved: Record<string, unknown>): Promise<UpgradePipelineResult> {
  const result = object(saved.result);
  const status = completedStatuses.find(value => value === result?.status);
  const head = saved.head;
  const expected = saved.fingerprint;
  if (!result || !status || !canonicalTimestamp(result.recordedAt) || !isCommit(head) || !digest(expected) || typeof saved.branch !== 'string' ||
    result.runId !== ctx.base.runId || result.baseRef !== ctx.base.baseRef || JSON.stringify(result.candidate) !== JSON.stringify(ctx.base.candidate)) {
    throw new UpgradeRecoveryRequired();
  }
  const restored = result as unknown as UpgradePipelineResult;
  const isAnalystFailure = status === 'ANALYST_FAILED' || (status === 'CANDIDATE_TIMEOUT' && result.analystFailure !== undefined);
  if (isAnalystFailure) {
    const evidence = decodeAnalystFailure(result.analystFailure);
    ctx.base.analystFailure = { ...evidence, safelyIsolated: false };
    if (!evidence.safelyIsolated || !isolationEligible(evidence) || head !== ctx.pinned.baseRef ||
      (status === 'CANDIDATE_TIMEOUT') !== (evidence.stop === 'CANDIDATE_TIMEOUT')) throw new UpgradeRecoveryRequired();
    if (ctx.input.keepWorktreeOnExit) {
      const current = await acquirePinnedWorktree(ctx.pinned, true).catch(() => undefined);
      if (!current || !await verifiedAnalystCheckout(ctx, current.worktreePath, String(saved.branch), expected)) throw new UpgradeRecoveryRequired();
    }
  }
  if (result.analystDeferReason !== undefined && (status !== 'DEFERRED' || !decodeAnalystDeferReason(result.analystDeferReason))) throw new UpgradeRecoveryRequired();
  const memoryStatus = memoryStatuses.find(value => value === status);
  if (memoryStatus) await recordUpgradeMemory({ ...ctx.memory, ...memoryIdentity(ctx), status: memoryStatus, baseRef: ctx.pinned.baseRef,
    recordedAt: restored.recordedAt, ...(restored.pr ? { prUrl: restored.pr.url } : {}),
    ...(restored.diagnosis ? { rootCauseCategory: restored.diagnosis.rootCauseCategory, conciseReason: restored.diagnosis.rootCauseCategory } : {}) });
  const localReviewRejected = ctx.input.publishPr === false && (status === 'CLEAN_UPGRADE' || status === 'REPAIRED') && restored.review &&
    (restored.review.decision !== 'APPROVE' || !restored.review.deterministicGatePassed);
  if (!ctx.input.keepWorktreeOnExit && status !== 'KEPT_DRAFT_HEAD_DRIFT' && status !== 'REPAIR_QUARANTINED' && !localReviewRejected) {
    await removePinnedWorktree(ctx.pinned, head, async path => {
      await authorizeWorktree(path, ctx.pinned.repo, ctx.pinned.baseRef, head);
      if (isAnalystFailure) return verifiedAnalystCheckout(ctx, path, String(saved.branch), expected);
      if (status === 'REPAIR_SETUP_ISOLATED') {
        const completed = await ctx.receipts.read('ENGINEER_COMPLETED');
        const dependencies = object(completed?.engineering)?.unchangedSetupDependencies;
        if (await ctx.receipts.read('PUBLICATION_STARTED') || typeof dependencies !== 'string' ||
          await installedDependencyFingerprint(path) !== dependencies) return false;
        if (ctx.publishing) {
          const target = upgradePublishingTarget(ctx.pinned.repo);
          const branch = String(saved.branch);
          const git = ctx.input.gitOps ?? defaultLifecycleGit;
          if (await git.remoteHead(path, branch, target) !== null ||
            await ctx.publishing.clients().githubClient.hasPullRequestByHead({ ...target, headBranch: branch })) return false;
        }
      }
      return (await revision(path, String(saved.branch))).head === head && await fingerprint(path) === expected;
    }).catch(() => { throw new UpgradeRecoveryRequired(); });
  }
  return restored;
}

function timed(ctx: Context, result: UpgradePipelineResult): UpgradePipelineResult {
  const elapsed = Math.trunc((ctx.input.now ?? Date.now)() - Date.parse(ctx.base.recordedAt));
  return { ...result, tokenUsage: ctx.receipts.tokenUsage(), durationMs: Number.isSafeInteger(elapsed) ? Math.max(0, elapsed) : 0 };
}

async function finalize(ctx: Context, entry: ManagedWorktree, result: UpgradePipelineResult, expected: unknown): Promise<UpgradePipelineResult> {
  result = timed(ctx, result);
  if (!completedStatuses.some(status => status === result.status)) return result;
  const { worktreePath, branchName } = entry;
  if (await fingerprint(worktreePath) !== expected) throw new UpgradeRecoveryRequired();
  const { head } = await revision(worktreePath, branchName);
  const payload = json({ result, head, fingerprint: expected, branch: branchName });
  await ctx.receipts.write('PIPELINE_FINALIZED', payload);
  return finish(ctx, payload);
}

async function execute(ctx: Context): Promise<UpgradePipelineResult> {
  let entry: ManagedWorktree | undefined;
  let analysis: Awaited<ReturnType<typeof analyst>> | undefined;
  let result: UpgradePipelineResult | undefined;
  let followup: Awaited<ReturnType<typeof executeEngineering>> | undefined;
  let complete: (() => Promise<UpgradePipelineResult>) | undefined;
  await ctx.receipts.runGraph([
    { id: 'worktree', run: async () => {
      candidateCheckpoint();
      entry = await worktree(ctx);
      const ready = await ctx.receipts.read('WORKTREE_READY');
      if (canonicalTimestamp(ready?.startedAt)) ctx.base.recordedAt = ready.startedAt;
    } },
    { id: 'migration_analyst', run: async () => {
      if (!entry) throw new UpgradeRecoveryRequired();
      candidateCheckpoint();
      analysis = await analyst(ctx, entry, analystOptions(ctx, entry));
      if (!('analystFailure' in analysis.handoff)) candidateCheckpoint();
    } },
    { id: 'migration_engineer', run: async () => {
      if (!entry || !analysis) throw new UpgradeRecoveryRequired();
      if (!('analystFailure' in analysis.handoff)) candidateCheckpoint();
      followup = await executeEngineering(ctx, entry, analysis);
    } },
    { id: 'independent_reviewer', run: async () => {
      if (followup?.phase === 'review') {
        candidateCheckpoint();
        complete = await followup.run();
      }
    } },
    { id: 'independent_diagnosis', run: async () => {
      if (followup?.phase === 'diagnosis') {
        candidateCheckpoint();
        complete = await followup.run();
        candidateCheckpoint();
      }
    } },
    { id: 'finalize', run: async () => {
      if (followup?.phase === 'finalize') complete = await followup.run();
      if (!complete) throw new UpgradeRecoveryRequired();
      result = await candidateBudget.run(undefined, complete);
    } },
  ]);
  if (!result) throw new UpgradeRecoveryRequired();
  return result.durationMs === undefined ? timed(ctx, result) : result;
}

function recreateForEngineering(ctx: Context, entry: ManagedWorktree, options: MigrationAnalystWorkflowOptions,
  probe: MigrationEngineeringInput['probeManifest']): NonNullable<MigrationEngineeringInput['recreateInterruptedCheckout']> {
  return async (restore, consumeRecovery) => {
    const { pinned, input } = ctx;
    const branch = entry.branchName;
    const { cwd } = await authorizeWorktree(entry.worktreePath, pinned.repo, pinned.baseRef);
    const target = upgradePublishingTarget(pinned.repo);
    const git = input.gitOps ?? defaultLifecycleGit;
    const github = ctx.publishing?.clients().githubClient;
    if (!github || await git.remoteHead(cwd, branch, target) !== null || await github.hasPullRequestByHead({ ...target, headBranch: branch })) {
      throw new UpgradeRecoveryRequired();
    }
    await verifyAnalysis(options, probe);
    await removePinnedWorktree(pinned, pinned.baseRef, async path => {
      const authorized = await authorizeWorktree(path, pinned.repo, pinned.baseRef);
      if (authorized.cwd !== cwd || (await revision(cwd, branch)).head !== pinned.baseRef ||
        await git.remoteHead(cwd, branch, target) !== null) return false;
      await consumeRecovery();
      return true;
    });
    const fresh = await acquirePinnedWorktree(pinned);
    if (fresh.worktreePath !== cwd || fresh.branchName !== branch) throw new UpgradeRecoveryRequired();
    if (probe) await restoreArchivedProbe(options, probe);
    await restore(cwd);
    await shiftEvents.getStore()?.('WORKTREE_RECREATED');
  };
}

type Followup = { phase: 'review' | 'diagnosis' | 'finalize'; run: () => Promise<() => Promise<UpgradePipelineResult>> };

async function executeEngineering(ctx: Context, entry: ManagedWorktree,
  { handoff, expected }: Awaited<ReturnType<typeof analyst>>): Promise<Followup> {
  const options = analystOptions(ctx, entry);
  const base = ctx.base;
  if (handoff.status !== 'BASELINE_PASS') {
    return { phase: 'finalize', run: async () => () => finalize(ctx, entry, { ...base, ...handoff }, expected) };
  }
  const { plan, baseline, probe } = handoff;
  const { pinned, input } = ctx;
  const redact = reviewRedactor({ ...options, migrationPlan: plan }, input.runtime);
  const engineeringInput: MigrationEngineeringInput = { ...options, migrationPlan: plan, baseline, baseRef: pinned.baseRef,
    maxRetries: input.maxRetries, bindTerminalCheckout: true,
    diagnoseRetry: async (attempt, raw, repaired, codes) => {
      const phase = `RETRY_DIAGNOSIS-${attempt}` as const;
      const observedCheckout = await fingerprint(entry.worktreePath);
      const saved = await ctx.receipts.read(phase);
      if (saved) {
        if (saved.checkout !== observedCheckout) throw new UpgradeRecoveryRequired();
        return saved as unknown as import('../agents/migration-engineer.js').RetryAdvice;
      }
      const { rootCauseCategory, recommendation, conciseReason, actionableHint, llmInvoked } = await runIndependentDiagnosisWorkflow({
        ...engineeringInput, runtime: input.runtime, stageAResult: baseline.result, stageBResult: raw, stageCResult: repaired,
        failureCodes: ['VERIFIED_REPAIR_FAILED', ...codes], ...(input.omegaRunner ? { runner: input.omegaRunner } : {}),
      });
      if (await fingerprint(entry.worktreePath) !== observedCheckout) throw new UpgradeRecoveryRequired();
      const advice = { rootCauseCategory, recommendation, conciseReason: redact(conciseReason).slice(0, 500),
        ...(actionableHint ? { actionableHint: redact(actionableHint).slice(0, 700) } : {}) };
      await ctx.receipts.write(phase, { ...advice, checkout: observedCheckout, llmInvoked });
      return advice;
    },
    ...(ctx.publishing ? { recreateInterruptedCheckout: recreateForEngineering(ctx, entry, options, probe) } : {}),
    verifyRecoveryArchive: async () => {
      if (!ctx.publishing) {
        // These receipts and the owner marker share the pipeline binding, which includes publishPr, the pinned ref, and checkout identity.
        const ready = await ctx.receipts.read('WORKTREE_READY');
        if (input.publishPr !== false || ready?.branch !== entry.branchName || !await ctx.receipts.read('ENGINEERING_STARTED') ||
          await ctx.receipts.read('PUBLICATION_STARTED')) throw new UpgradeRecoveryRequired();
        const owned = await acquirePinnedWorktree(pinned, true);
        if (owned.worktreePath !== entry.worktreePath || owned.branchName !== entry.branchName) throw new UpgradeRecoveryRequired();
      } else {
        const target = upgradePublishingTarget(pinned.repo);
        const git = input.gitOps ?? defaultLifecycleGit;
        if (await git.remoteHead(entry.worktreePath, entry.branchName, target) !== null ||
          await ctx.publishing.clients().githubClient.hasPullRequestByHead({ ...target, headBranch: entry.branchName })) throw new UpgradeRecoveryRequired();
        const owned = await acquirePinnedWorktree(pinned, true);
        if (owned.worktreePath !== entry.worktreePath || owned.branchName !== entry.branchName) throw new UpgradeRecoveryRequired();
      }
      await verifyAnalysis(options, probe);
    }, ...(probe ? { probeManifest: probe } : {}),
    ...(input.confirmWriterTreeStopped ? { confirmWriterTreeStopped: input.confirmWriterTreeStopped } : {}),
    ...(input.tirionExecutor ? { executor: input.tirionExecutor } : {}), ...(input.installer ? { installer: input.installer } : {}),
    ...(input.sonarServerName ? { sonarServerName: input.sonarServerName } : {}),
    redactEvidence: text => {
      const scrubbed = redactSonarQubeCredential(input.sonarClient, text);
      return redact(input.githubClient?.redact(scrubbed) ?? scrubbed);
    } };
  const step = await engineer(ctx, engineeringInput, options, expected);
  const { engineering } = step;
  const repaired = engineering.stageCResult ?? engineering.lastStageCResult;
  const stages = { original: baseline.result, ...(engineering.stageBResult ? { raw: engineering.stageBResult } : {}),
    ...(repaired ? { repaired } : {}) };
  const status = completedStatuses.find(value => value === engineering.status);
  if (!status) throw new UpgradeRecoveryRequired();
  const result: UpgradePipelineResult = { ...base, status, stages, attemptsUsed: engineering.attempts,
    ...(engineering.diagnostics ? { engineeringDiagnostics: engineering.diagnostics } : {}),
    ...(engineering.recoveredRegressionAttempts ? { recoveredRegressionAttempts: engineering.recoveredRegressionAttempts } : {}),
    ...(probe ? { probeDigest: probe.probeSha256, behaviorCases: probe.testCaseNames.slice(0, 5).map(name => redact(name).slice(0, 100)) } : {}), ...(engineering.antiCheatReport ? { antiCheat: engineering.antiCheatReport } : {}) };
  if (engineeredSuccess(engineering)) return { phase: 'review', run: () => publishOrReview(ctx, entry, engineeringInput, step, result) };
  if (await fingerprint(entry.worktreePath) !== step.fingerprint) throw new UpgradeRecoveryRequired();
  return { phase: status === 'INSTALL_FAIL' || status === 'REPAIR_FAILED' ? 'diagnosis' : 'finalize', run: async () => {
    if (status === 'INSTALL_FAIL' || status === 'REPAIR_FAILED') result.diagnosis = await diagnose(ctx, engineeringInput, step);
    return () => finalize(ctx, entry, result, step.fingerprint);
  } };
}

async function publishOrReview(ctx: Context, entry: ManagedWorktree, input: MigrationEngineeringInput, step: EngineerHandoff, result: UpgradePipelineResult) {
  const saved = await ctx.receipts.read('PR_LIFECYCLE_COMPLETED');
  if (saved) return () => finalize(ctx, entry, { ...result, ...object(saved.outcome) }, saved.fingerprint);
  await verifyAnalysis(analystOptions(ctx, entry), input.probeManifest).catch(() => { throw new UpgradeRecoveryRequired(); });
  const { outcome, expected } = await recordPublication(ctx, entry, input, step);
  if (outcome.status && !completedStatuses.some(status => status === outcome.status)) return async () => timed(ctx, { ...result, ...outcome });
  if (!expected || await candidateBudget.run(undefined, () => fingerprint(entry.worktreePath)) !== expected) throw new UpgradeRecoveryRequired();
  await ctx.receipts.write('PR_LIFECYCLE_COMPLETED', json({ outcome, fingerprint: expected }));
  return () => finalize(ctx, entry, { ...result, ...outcome }, expected);
}

/** Inspect the last validated receipt using the same execution binding as resume. */
export async function readUpgradeRecoveryPhase(input: UpgradePipelineInput): Promise<UpgradePhase | undefined> {
  const { receipts } = await context(input);
  return receipts.latestPhase();
}

async function savedDeadline(ctx: Context): Promise<number> {
  const { receipts, input } = ctx;
  const prior = await receipts.read('CANDIDATE_DEADLINE');
  if (prior) {
    if (typeof prior.deadline !== 'number' || !Number.isSafeInteger(prior.deadline) || prior.deadline < 1) throw new UpgradeRecoveryRequired();
    return prior.deadline;
  }
  const limit = input.candidateBudgetMs ?? CANDIDATE_BUDGET_MS;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > CANDIDATE_BUDGET_MS) throw new Error('Invalid candidate budget');
  const ready = await receipts.read('WORKTREE_READY');
  if (ready && !canonicalTimestamp(ready.startedAt)) throw new UpgradeRecoveryRequired();
  const started = ready ? Date.parse(String(ready.startedAt)) : (input.candidateClock ?? Date.now)();
  const deadline = started + limit;
  if (!Number.isSafeInteger(deadline) || deadline < 1) throw new UpgradeRecoveryRequired();
  await receipts.write('CANDIDATE_DEADLINE', { deadline });
  return deadline;
}

async function stoppedPipeline(ctx: Context, stop: ExecutionStopped): Promise<UpgradePipelineResult> {
  const { receipts, base } = ctx;
  const ready = await receipts.read('WORKTREE_READY');
  const budgetOutcome = timed(ctx, { ...base, status: stop.reason });
  const processed = await receipts.read('ENGINEER_COMPLETED');
  const prepared = await receipts.read('ANALYST_COMPLETED');
  const proof = processed ?? prepared ?? ready;
  if (await receipts.read('PUBLICATION_STARTED') ||
    (!processed && await receipts.read('ENGINEERING_STARTED')) ||
    (!prepared && (await receipts.read('ANALYST_STARTED') || (ready && !await receipts.read('WORKTREE_STARTED')))) ||
    (await receipts.read('BASELINE_PREPARATION_STARTED') && !await receipts.read('BASELINE_PREPARED') &&
      !await receipts.read('BASELINE_PREPARATION_STOPPED'))) return timed(ctx, base);
  if (!ready) return await receipts.read('WORKTREE_STARTED') ? timed(ctx, base) : budgetOutcome;
  if (!digest(proof?.fingerprint)) return timed(ctx, base);
  // A saved phase plus a matching owned checkout can be retained on shutdown or removed on timeout.
  const entry = await acquirePinnedWorktree(ctx.pinned, true).catch(() => undefined);
  if (!entry || await fingerprint(entry.worktreePath) !== proof.fingerprint) return timed(ctx, base);
  if (stop.reason === 'OPERATOR_SHUTDOWN') return budgetOutcome;
  return finalize(ctx, entry, budgetOutcome, proof.fingerprint);
}

export async function runUpgradePipeline(input: UpgradePipelineInput): Promise<UpgradePipelineResult> {
  const ctx = await context(input);
  return ctx.receipts.lock(async () => {
    try {
      const started = await ctx.receipts.read('WORKTREE_STARTED');
      // No legacy receipt or path is rewritten. Choose its old layout before any adoption or cleanup.
      if (started?.layout === undefined) {
        if (started || await ctx.receipts.read('WORKTREE_READY')) ctx.pinned = ctx.legacyPinned;
      } else if (started.layout !== 'compact-v1') throw new UpgradeRecoveryRequired();
      const terminal = await ctx.receipts.read('PIPELINE_FINALIZED');
      if (terminal) return await finish(ctx, terminal);
      if (!await ctx.receipts.read('WORKTREE_READY') && !input.ignoreMemory) {
        const memory = await checkUpgradeMemory({ ...ctx.memory, ...memoryIdentity(ctx) });
        if (memory.shouldSkip) return timed(ctx, { ...ctx.base, status: 'SKIPPED_BY_MEMORY', memory });
      }
      const deadline = await savedDeadline(ctx);
      const budget = createCandidateBudget(deadline, input.candidateClock, input.signal);
      try { return await candidateBudget.run(budget, () => execute(ctx)); }
      catch (error) {
        const stop = budget.stop();
        if (stop) await shiftEvents.getStore()?.(stop.reason, { deadline });
        if (stop && error instanceof ExecutionStopped) return await stoppedPipeline(ctx, stop);
        if (stop && error instanceof UpgradeRecoveryRequired) return timed(ctx, ctx.base);
        throw error;
      }
    } catch (error) {
      if (error instanceof UpgradeRecoveryRequired) return timed(ctx, ctx.base);
      // Unknown tool errors may carry command output or credentials. Do not copy them into results or receipts.
      throw new Error('Upgrade pipeline interrupted; worktree retained for recovery');
    }
  });
}
