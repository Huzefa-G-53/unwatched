import { realpath } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { isCommit, inside, object, sha256 } from '../agents/analyst-safety.js';
import { assertInitialCheckout, authorizeWorktree, effectiveLockfile, engineerGit } from '../agents/engineer-audit.js';
import type { MigrationEngineeringInput } from '../agents/migration-engineer.js';
import { reviewRedactor } from '../agents/reviewer-context.js';
import { MAX_RETRIES, parseTargetRepoConfig, parseUpgradeCandidate, WIP_CAP } from '../contracts/schemas.js';
import type { TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { passed, runStageCommand } from '../engine/stage-command.js';
import { upgradeDifference, upgradeKey } from '../engine/upgrade-identity.js';
import { acquirePinnedWorktree, removePinnedWorktree } from '../engine/worktree-manager.js';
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
  githubClient?: PrLifecycleInput['githubClient'];
  sonarClient?: PrLifecycleInput['sonarClient'] & Partial<Pick<ReturnType<typeof createSonarQubeClient>, 'getProjectMeasures'>>;
  managedRepositories?: readonly GitHubRepository[];
  githubToken?: string;
  sonarToken?: string;
  sonarOrganization?: string;
  polling?: PrLifecycleInput['polling'];
  sleep?: SonarPrPollOptions['sleep'];
  now?: () => number;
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
  const worktreeRoot = resolve(parent, sha256(id));
  const targetPath = join(worktreeRoot, candidate.idempotencyKey);
  const memoryRoot = input.memory?.root ?? join(dirname(dirname(file)), 'upgrade-memory');
  for (const root of [dirname(file), resolve(memoryRoot)]) {
    if ([checkout, targetPath].some(path => !relative(path, root) || inside(path, root))) throw new Error('State inside target checkout');
  }
  if (!input.memory?.store) await stateDirectory(memoryRoot, true);
  const recordedAt = new Date((input.now ?? Date.now)()).toISOString();
  const base: UpgradePipelineResult = { runId: input.runId, candidate, repoName: repo.name, baseRef: input.baseRef, recordedAt,
    status: 'RECOVERY_REQUIRED', attemptsUsed: 0, headSha: null };
  const credentials = [...input.credentialValues ?? [], input.githubToken, input.sonarToken,
    process.env.GITHUB_TOKEN, process.env.SONAR_TOKEN, process.env.NIGHTSHIFT_LLM_API_KEY, process.env.OPENAI_API_KEY, process.env.OMNIROUTE_API_KEY].filter((v): v is string => Boolean(v));
  assertStateContainsNoCredentials(JSON.stringify(base), credentials);
  const receipts = await upgradeReceipts(input.runtime, [checkout, targetPath], id, binding, credentials, async phase => {
    if (phase !== 'PUBLICATION_STARTED' && phase !== 'ENGINEERING_STARTED' && phase !== 'BASELINE_PREPARED') await input.journal?.appendUpgradeMilestone(phase, [checkout, targetPath]);
    await input.afterPhase?.(phase);
  });
  return { input, pinned: { repo, candidate, worktreeRoot, baseRef: input.baseRef, owner: binding }, receipts,
    publishing: publication(input, repo), memory: { root: memoryRoot, ...(input.now ? { now: input.now } : {}), ...input.memory }, base, credentials };
}

function memoryIdentity(ctx: Context) {
  const { idempotencyKey, packageName, currentVersion, targetVersion, repoId } = ctx.pinned.candidate;
  return { repoKey: repoId, idempotencyKey, packageName, currentVersion, targetVersion };
}

async function worktree(ctx: Context): Promise<ManagedWorktree> {
  const ready = await ctx.receipts.read('WORKTREE_READY');
  const entry = await acquirePinnedWorktree(ctx.pinned, ready !== undefined).catch(() => { throw new UpgradeRecoveryRequired(); });
  const { worktreePath, branchName } = entry;
  await authorizeWorktree(worktreePath, ctx.pinned.repo, ctx.pinned.baseRef).catch(() => { throw new UpgradeRecoveryRequired(); });
  if (ready) {
    if (ready.branch !== branchName || !digest(ready.fingerprint)) throw new UpgradeRecoveryRequired();
    return entry;
  }
  const { head } = await revision(worktreePath, branchName);
  if (head !== ctx.pinned.baseRef) throw new UpgradeRecoveryRequired();
  await assertInitialCheckout(worktreePath, head).catch(() => { throw new UpgradeRecoveryRequired(); });
  await ctx.receipts.write('WORKTREE_READY', { branch: branchName, fingerprint: await fingerprint(worktreePath), startedAt: ctx.base.recordedAt });
  return entry;
}

function hasAnalystMethods(client: UpgradePipelineInput['sonarClient']): client is NonNullable<MigrationAnalystWorkflowOptions['sonarClient']> & NonNullable<UpgradePipelineInput['sonarClient']> {
  return typeof client?.getProjectMeasures === 'function';
}

function localReleaseFetch(fetchImpl: typeof fetch | undefined): typeof fetch {
  return (resource, init) => {
    if (fetchImpl && URL.parse(String(resource))?.origin === 'https://registry.npmjs.org') return fetchImpl(resource, init);
    return Promise.resolve(new Response(null, { status: 503 }));
  };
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
    releaseOptions: { ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}), ...(githubToken && input.publishPr !== false ? { githubToken } : {}),
      ...(input.publishPr === false ? { fetchImpl: localReleaseFetch(input.fetchImpl) } : {}) } };
}

class BaselinePreparationFailed extends Error {}

async function prepareBaseline(ctx: Context, path: string) {
  if (await ctx.receipts.read('BASELINE_PREPARED')) return;
  const ready = await ctx.receipts.read('WORKTREE_READY');
  if (await fingerprint(path) !== ready?.fingerprint) throw new UpgradeRecoveryRequired();
  const install = ctx.input.baselineInstaller;
  if (!install && !await effectiveLockfile(path)) throw new BaselinePreparationFailed();
  const result = await (install ? install(path) : runStageCommand(path, ['npm', 'ci', '--ignore-scripts'], 300_000));
  if (await fingerprint(path) !== ready?.fingerprint) throw new UpgradeRecoveryRequired();
  if (!passed(result)) throw new BaselinePreparationFailed();
  await ctx.receipts.write('BASELINE_PREPARED', {});
}

async function analyst(ctx: Context, entry: ManagedWorktree, options: MigrationAnalystWorkflowOptions) {
  const saved = await ctx.receipts.read('ANALYST_COMPLETED');
  if (saved) return { handoff: await restoreAnalyst(saved, options), expected: saved.fingerprint };
  await prepareBaseline(ctx, entry.worktreePath);
  const ready = await ctx.receipts.read('WORKTREE_READY');
  const restoreOnly = await fingerprint(entry.worktreePath) !== ready?.fingerprint;
  const handoff = await analyze({ ...options, restoreOnly });
  const probe = handoff.status === 'BASELINE_PASS' ? handoff.probe : undefined;
  if (await fingerprint(entry.worktreePath, probe, false) !== ready?.fingerprint) throw new UpgradeRecoveryRequired();
  const expected = await fingerprint(entry.worktreePath, probe);
  await ctx.receipts.write('ANALYST_COMPLETED', json({ ...handoff, fingerprint: expected }));
  return { handoff, expected };
}

async function engineer(ctx: Context, input: MigrationEngineeringInput, options: MigrationAnalystWorkflowOptions, expected: unknown): Promise<EngineerHandoff> {
  const saved = await ctx.receipts.read('ENGINEER_COMPLETED');
  if (saved) {
    const recovered = restoreEngineer(saved, input.maxRetries);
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
  return { outcome: { headSha: head, review: { ...reviewReceipt(review), canPromoteToReady: false } }, expected };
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

const completedStatuses = [...memoryStatuses, 'BASELINE_FAIL'] as const;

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
  const memoryStatus = memoryStatuses.find(value => value === status);
  if (memoryStatus) await recordUpgradeMemory({ ...ctx.memory, ...memoryIdentity(ctx), status: memoryStatus, baseRef: ctx.pinned.baseRef,
    recordedAt: restored.recordedAt, ...(restored.pr ? { prUrl: restored.pr.url } : {}),
    ...(restored.diagnosis ? { rootCauseCategory: restored.diagnosis.rootCauseCategory, conciseReason: restored.diagnosis.rootCauseCategory } : {}) });
  const localReviewRejected = ctx.input.publishPr === false && restored.review &&
    (restored.review.decision !== 'APPROVE' || !restored.review.deterministicGatePassed);
  if (!ctx.input.keepWorktreeOnExit && status !== 'KEPT_DRAFT_HEAD_DRIFT' && !localReviewRejected) {
    await removePinnedWorktree(ctx.pinned, head, async path => {
      await authorizeWorktree(path, ctx.pinned.repo, ctx.pinned.baseRef, head);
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
      entry = await worktree(ctx);
      const ready = await ctx.receipts.read('WORKTREE_READY');
      if (canonicalTimestamp(ready?.startedAt)) ctx.base.recordedAt = ready.startedAt;
    } },
    { id: 'migration_analyst', run: async () => {
      if (!entry) throw new UpgradeRecoveryRequired();
      analysis = await analyst(ctx, entry, analystOptions(ctx, entry));
    } },
    { id: 'migration_engineer', run: async () => {
      if (!entry || !analysis) throw new UpgradeRecoveryRequired();
      followup = await executeEngineering(ctx, entry, analysis);
    } },
    { id: 'independent_reviewer', run: async () => {
      if (followup?.phase === 'review') complete = await followup.run();
    } },
    { id: 'independent_diagnosis', run: async () => {
      if (followup?.phase === 'diagnosis') complete = await followup.run();
    } },
    { id: 'finalize', run: async () => {
      if (followup?.phase === 'finalize') complete = await followup.run();
      if (!complete) throw new UpgradeRecoveryRequired();
      result = await complete();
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
    const status = handoff.status;
    return { phase: 'finalize', run: async () => () => finalize(ctx, entry, { ...base, status }, expected) };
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
    recreateInterruptedCheckout: recreateForEngineering(ctx, entry, options, probe),
    verifyRecoveryArchive: () => verifyAnalysis(options, probe), ...(probe ? { probeManifest: probe } : {}),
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
  if (!expected || await fingerprint(entry.worktreePath) !== expected) throw new UpgradeRecoveryRequired();
  await ctx.receipts.write('PR_LIFECYCLE_COMPLETED', json({ outcome, fingerprint: expected }));
  return () => finalize(ctx, entry, { ...result, ...outcome }, expected);
}

/** Inspect the last validated receipt using the same execution binding as resume. */
export async function readUpgradeRecoveryPhase(input: UpgradePipelineInput): Promise<UpgradePhase | undefined> {
  const { receipts } = await context(input);
  return receipts.latestPhase();
}

export async function runUpgradePipeline(input: UpgradePipelineInput): Promise<UpgradePipelineResult> {
  const ctx = await context(input);
  return ctx.receipts.lock(async () => {
    try {
      const terminal = await ctx.receipts.read('PIPELINE_FINALIZED');
      if (terminal) return await finish(ctx, terminal);
      if (!await ctx.receipts.read('WORKTREE_READY') && !input.ignoreMemory) {
        const memory = await checkUpgradeMemory({ ...ctx.memory, ...memoryIdentity(ctx) });
        if (memory.shouldSkip) return timed(ctx, { ...ctx.base, status: 'SKIPPED_BY_MEMORY', memory });
      }
      return await execute(ctx);
    } catch (error) {
      if (error instanceof BaselinePreparationFailed) return timed(ctx, { ...ctx.base, status: 'BASELINE_PREPARATION_FAILED' });
      if (error instanceof UpgradeRecoveryRequired) return timed(ctx, ctx.base);
      // Unknown tool errors may carry command output or credentials. Do not copy them into results or receipts.
      throw new Error('Upgrade pipeline interrupted; worktree retained for recovery');
    }
  });
}
