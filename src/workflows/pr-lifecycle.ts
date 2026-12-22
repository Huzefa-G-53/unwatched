import { dirname } from 'node:path';
import { getOmegaCheckpointFile } from '../integrations/omega-runtime.js';
import { isCommit, sha256 } from '../agents/analyst-safety.js';
import type { SonarFailingCondition } from '../agents/engineer-prompts.js';
import { auditUpgrade, authorizeWorktree, checkoutFingerprint, engineerGit, probeIntact } from '../agents/engineer-audit.js';
import { reviewMigration } from '../agents/independent-reviewer.js';
import { installedDependencyFingerprint } from '../agents/repair-execution-inputs.js';
import type { IndependentReviewResult } from '../agents/independent-reviewer.js';
import { runSonarGateRepairLoop, validateEngineerInput } from '../agents/migration-engineer.js';
import type { EngineeringInput, EngineeringResult, EngineerStep } from '../agents/migration-engineer.js';
import { reviewRedactor, reviewSnapshotMatches } from '../agents/reviewer-context.js';
import type { ReviewSnapshot, ReviewerGateInput } from '../agents/reviewer-context.js';
import { MAX_RETRIES, REVIEW_OUTCOMES, WIP_CAP, parseStageExperimentResult } from '../contracts/schemas.js';
import type { StageExperimentResult } from '../contracts/schemas.js';
import { captureProcessIdentity } from '../engine/process-identity.js';
import { BRANCH_PREFIX, upgradeKey } from '../engine/upgrade-identity.js';
import { buildMigrationPrBody, validateGitHubRepository } from '../integrations/github-pr.js';
import type { GitHubPrClient, GitHubPullRequest, GitHubRepository } from '../integrations/github-pr.js';
import type { OmegaPromptRunner, OmegaRuntime } from '../integrations/omega-runtime.js';
import { redactSonarQubeCredential } from '../integrations/sonarqube-client.js';
import { pollSonarPullRequestGate, resolveSonarPolling } from '../integrations/sonarqube-pr-poller.js';
import type { SonarPrGateSnapshot, SonarPrPollOptions } from '../integrations/sonarqube-pr-poller.js';
import { cleanCheckout, commitVerifiedTree, defaultLifecycleGit, previewTree, revision, stageTree } from './pr-lifecycle-git.js';
import type { LifecycleGitOps } from './pr-lifecycle-git.js';
import { CleanVerificationFailure, verifyCleanCommit } from './clean-verification.js';
import { restoreArchivedProbe, verifyArchivedProbe } from './migration-analyst.js';
import { lifecycleJournal } from './pr-lifecycle-journal.js';
import type { LifecycleJournal } from './pr-lifecycle-journal.js';
import { candidateBudget, candidateCheckpoint, ExecutionStopped } from '../execution-budget.js';

export interface PrLifecycleInput extends EngineeringInput {
  /** Installer injection for offline execution; the lifecycle always runs and evaluates verification itself. */
  cleanInstaller?: import('../engine/raw-upgrade.js').Installer;
  runtime: OmegaRuntime;
  engineering: EngineeringResult;
  stageBinding: NonNullable<ReviewerGateInput['stageBinding']>;
  /** Exact pre-commit checkout for the single-upgrade pipeline's tree handoff. */
  initialFingerprint?: string;
  baselineTestCount?: number | null;
  candidateTestCount?: number | null;
  githubClient: GitHubPrClient;
  sonarClient: SonarPrPollOptions['client'];
  polling?: Pick<SonarPrPollOptions, 'now' | 'sleep' | 'timeoutMs' | 'pollIntervalMs'>;
  /** All repositories covered by this scheduler, including the target. Share the Omega state directory across workers. */
  managedRepositories: readonly GitHubRepository[];
  wipCap?: number;
  shiftPullRequests?: readonly { target: GitHubRepository; number: number }[];
  gitOps?: LifecycleGitOps;
  tirionExecutor?: EngineeringInput['executor'];
  omegaRunner?: OmegaPromptRunner;
}
export type LifecycleStatus = 'PROMOTED_READY' | 'KEPT_DRAFT_SONAR_FAILED' | 'KEPT_DRAFT_SONAR_TIMEOUT'
  | 'KEPT_DRAFT_REVIEW_REJECTED' | 'KEPT_DRAFT_HEAD_DRIFT' | 'PROMOTION_STATE_UNCERTAIN' | 'CHEAT_ABORT'
  | 'WIP_LIMIT' | 'INVALID_HANDOFF' | 'RECOVERY_REQUIRED' | 'LIFECYCLE_FAILED'
  | 'REMOTE_READ_FAILED' | 'KEPT_DRAFT_REMOTE_READ_FAILED' | 'CANDIDATE_TIMEOUT';
export interface CleanPublicationEvidence {
  head: string; tree: string; probeDigest: string | null; result: 'passed' | 'failed';
}
export interface PrLifecycleResult {
  cleanInstall?: CleanPublicationEvidence;
  sonarComparison?: import('../reports/report-types.js').SonarComparison;
  status: LifecycleStatus; attemptsUsed: number; headSha: string | null;
  pullRequest?: GitHubPullRequest; sonarSnapshot?: SonarPrGateSnapshot; reviewResult?: IndependentReviewResult;
  checkoutBinding?: string;
}
interface Progress {
  head: string; tree: string; used: number; repaired?: StageExperimentResult; count: number | null;
  checkoutBinding?: string;
}
interface Context {
  input: PrLifecycleInput; cwd: string; branch: string; target: GitHubRepository; journal: LifecycleJournal; git: LifecycleGitOps;
  redact: (text: string) => string; progress: Progress; result: PrLifecycleResult;
}

function validCount(value: number | null | undefined) { return value == null || Number.isSafeInteger(value) && value >= 0; }
function cleanStage(value: unknown, stage: 'RAW_UPGRADE' | 'REPAIRED_UPGRADE', locked: boolean) {
  const parsed = parseStageExperimentResult(value);
  if (parsed.stage !== stage || parsed.classification !== 'CLEAN_UPGRADE' || !parsed.existingTestsPassed || (locked && !parsed.probeTestsPassed)) {
    throw new Error('Upgrade was not verified');
  }
  return parsed;
}
function targetFor(repoUrl: string): GitHubRepository {
  const url = URL.parse(repoUrl);
  if (url?.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) throw new Error('Invalid GitHub target');
  const [owner, repo, ...rest] = url.pathname.slice(1).replace(/\/$/, '').split('/');
  if (!owner || !repo || rest.length) throw new Error('Invalid GitHub target');
  const target = { owner, repo: repo.replace(/\.git$/, '') };
  validateGitHubRepository(target);
  return target;
}
const targetKey = ({ owner, repo }: GitHubRepository) => `${owner}/${repo}`.toLowerCase();
function validate(input: PrLifecycleInput) {
  const { repo, candidate, probe } = validateEngineerInput(input);
  const target = targetFor(repo.repoUrl);
  const key = upgradeKey(repo.id, candidate.packageName, candidate.targetVersion);
  const outcome = input.engineering;
  if (candidate.idempotencyKey !== key || repo.baseBranch !== 'main' || outcome.antiCheatReport?.passed !== true
    || outcome.antiCheatReport.violations.length || !validCount(input.baselineTestCount) || !validCount(input.candidateTestCount)
    || !Number.isInteger(outcome.attempts) || outcome.attempts < 0 || outcome.attempts > input.maxRetries || input.maxRetries > MAX_RETRIES
    || !isCommit(input.stageBinding.sha) || input.stageBinding.probeSha256 !== probe?.probeSha256
    || !['tree', 'commit'].includes(input.stageBinding.kind)) throw new Error('Invalid lifecycle handoff');
  if (outcome.stageBResult !== undefined && parseStageExperimentResult(outcome.stageBResult).stage !== 'RAW_UPGRADE') throw new Error('Invalid Stage B handoff');
  if (outcome.status === 'CLEAN_UPGRADE' && outcome.attempts === 0 && outcome.stageCResult === undefined) cleanStage(outcome.stageBResult, 'RAW_UPGRADE', !!probe);
  else if (outcome.status === 'REPAIRED' && outcome.attempts > 0) cleanStage(outcome.stageCResult, 'REPAIRED_UPGRADE', !!probe);
  else throw new Error('Invalid lifecycle handoff');
  const cap = input.wipCap ?? WIP_CAP;
  if (!Number.isInteger(cap) || cap < 1 || cap > WIP_CAP || !input.managedRepositories.some((repo) => targetKey(repo) === targetKey(target))) {
    throw new Error('Invalid WIP configuration');
  }
  input.managedRepositories.forEach(validateGitHubRepository);
  return { target, branch: `${BRANCH_PREFIX}${key.slice(4)}` };
}

function receipt(context: Context, progress = context.progress) {
  return { idempotencyKey: context.input.candidate.idempotencyKey, head: progress.head, tree: progress.tree, attemptsUsed: progress.used,
    candidateTestCount: progress.count, repaired: progress.repaired !== undefined,
    ...(progress.checkoutBinding ? { checkoutBinding: progress.checkoutBinding } : {}) };
}

async function hasCleanVerification(context: Context) {
  const { input, progress, journal } = context;
  const saved = await journal.read(`CLEAN_VERIFIED-${progress.used}`);
  if (saved?.head !== progress.head || saved.tree !== progress.tree || saved.classification !== 'CLEAN_UPGRADE' ||
    saved.probeSha256 !== (input.probeManifest?.probeSha256 ?? null)) return false;
  if (input.probeManifest) await verifyArchivedProbe(input, input.probeManifest);
  context.result.cleanInstall = { head: progress.head, tree: progress.tree, probeDigest: input.probeManifest?.probeSha256 ?? null, result: 'passed' };
  return true;
}

async function savePush(context: Context, previous: string | null) {
  const { git, cwd, branch, progress, target, journal, input } = context;
  const local = await revision(cwd, branch);
  if (local.head !== progress.head || local.tree !== progress.tree || !await cleanCheckout(cwd, local.head, input.probeManifest)) {
    throw new Error('Checkout drift before push');
  }
  if (input.initialFingerprint) {
    const binding = await checkoutFingerprint(cwd);
    if (!await probeIntact(cwd, input.probeManifest) || (progress.checkoutBinding && progress.checkoutBinding !== binding)) {
      throw new Error('Verified checkout has changed');
    }
    progress.checkoutBinding = binding;
  }
  const cleanPhase = `CLEAN_VERIFIED-${progress.used}`;
  if (!await journal.read(cleanPhase)) {
    const verified = await verifyCleanCommit(input, local.head, local.tree, async worktreePath => {
      if (input.probeManifest) await restoreArchivedProbe({ ...input, worktreePath }, input.probeManifest);
    }, input.cleanInstaller).catch(async (error: unknown) => {
      await journal.write(`CLEAN_VERIFICATION_FAILED-${progress.used}`, { ...receipt(context),
        boundary: error instanceof CleanVerificationFailure ? error.message : 'UNKNOWN' }, true);
      context.result.cleanInstall = { head: local.head, tree: local.tree, probeDigest: input.probeManifest?.probeSha256 ?? null, result: 'failed' };
      throw error;
    });
    if (verified.head !== local.head || verified.tree !== local.tree || verified.classification !== 'CLEAN_UPGRADE' ||
      verified.probeSha256 !== (input.probeManifest?.probeSha256 ?? null) || !await cleanCheckout(cwd, local.head, input.probeManifest)) {
      throw new Error('Clean verification is not bound to the proposed checkout');
    }
    await journal.write(cleanPhase, verified);
  }
  if (!await hasCleanVerification(context)) throw new Error('Clean verification receipt unavailable');
  const pushPhase = `BRANCH_PUSH_STARTED-${progress.used}`;
  const intent = await journal.read(pushPhase);
  if (intent && (intent.head !== progress.head || intent.tree !== progress.tree || intent.previous !== previous)) {
    throw new Error('Push intent does not match the verified checkout');
  }
  // Once a push was reserved, even a failed observation cannot prove it did not apply.
  const observe = () => git.remoteHead(cwd, branch, target);
  const remote = intent ? await observe() : await remoteLifecycle(observe);
  if (remote !== progress.head) {
    if (intent) throw new Error('Prior push remains unconfirmed');
    if (remote !== previous) throw new Error('Conflicting remote revision');
    if (previous) await engineerGit(cwd, 'merge-base', '--is-ancestor', previous, progress.head);
    const current = await revision(cwd, branch);
    if (current.head !== local.head || current.tree !== local.tree || !await cleanCheckout(cwd, local.head, input.probeManifest)) {
      throw new Error('Verified checkout changed before publication');
    }
    candidateCheckpoint();
    await journal.write(pushPhase, { ...receipt(context), previous });
    candidateCheckpoint();
    await git.push(cwd, branch, progress.head, target);
    if (await git.remoteHead(cwd, branch, target) !== progress.head) throw new Error('Push could not be verified');
  }
  await journal.write(`BRANCH_PUSHED-${progress.used}`, receipt(context));
  context.result.headSha = progress.head;
  if (progress.checkoutBinding) context.result.checkoutBinding = progress.checkoutBinding;
}

async function commitVerified(context: Context, options: { tree?: string; fingerprint?: string; raw?: boolean; initial?: boolean }) {
  const { cwd, branch, git, input } = context;
  const before = await revision(cwd, branch);
  await assertAudit(context, before.head, options.raw ?? false);
  if (options.fingerprint && await checkoutFingerprint(cwd, input.probeManifest) !== options.fingerprint) throw new Error('Tested checkout changed');
  const initialFingerprint = options.initial ? input.initialFingerprint : undefined;
  if (initialFingerprint && before.head === input.baseRef && initialFingerprint !== await checkoutFingerprint(cwd)) throw new Error('Initial checkout drift');
  const expectedTree = options.tree ?? await stageTree(cwd, input.probeManifest);
  return commitVerifiedTree(cwd, branch, input.baseRef, expectedTree, git, input.probeManifest,
    options.initial ? input.baseRef : options.fingerprint ? before.head : undefined);
}

async function assertAudit(context: Context, head: string, raw: boolean) {
  const { input, cwd } = context;
  const audit = await auditUpgrade({ cwd, pinned: input.baseRef, head, candidate: input.candidate, probe: input.probeManifest,
    baselineCount: input.baselineTestCount ?? null }, raw, context.progress.count);
  if (!audit.passed || !await probeIntact(cwd, input.probeManifest)) throw new Error('Checkout failed anti-cheat audit');
}

function summary(context: Context) {
  const { input, result, progress } = context;
  const stageC = progress.repaired ?? input.engineering.stageCResult;
  return buildMigrationPrBody({ candidate: input.candidate, migrationPlan: input.migrationPlan,
    stages: [input.baseline.result, input.engineering.stageBResult, stageC].filter((stage): stage is StageExperimentResult => Boolean(stage)),
    ...(input.probeManifest ? { probeManifest: input.probeManifest } : {}), antiCheatPassed: true, redact: context.redact,
    ...(result.sonarSnapshot ? { sonarStatus: result.sonarSnapshot.status } : {}),
    ...(result.reviewResult ? { reviewStatus: result.reviewResult.decision, blockingCodes: result.reviewResult.blockingCodes } : {}),
  });
}

async function checkCapacity(context: Context): Promise<boolean> {
  const { input } = context;
  const unique = new Map(input.managedRepositories.map((target) => [targetKey(target), target]));
  let total = 0;
  for (const target of unique.values()) {
    const open = await input.githubClient.listOpenNightShiftPullRequests(target);
    const key = targetKey(target);
    const numbers = new Set(open.map(pr => pr.number));
    for (const prior of input.shiftPullRequests ?? []) {
      if (targetKey(prior.target) !== key) continue;
      const current = await input.githubClient.getPullRequest({ ...target, pullNumber: prior.number });
      if (current.number !== prior.number) throw new Error('Unexpected pull request identity');
      if (current.open) numbers.add(prior.number);
      else numbers.delete(prior.number);
    }
    if (key === targetKey(context.target) && numbers.size >= input.repo.maxOpenPrs) return false;
    total += numbers.size;
    if (total >= (input.wipCap ?? WIP_CAP)) return false;
  }
  return true;
}

async function openDraft(context: Context) {
  const { input, target, branch, progress, journal } = context;
  const client = input.githubClient;
  const find = { ...target, headBranch: branch, idempotencyKey: input.candidate.idempotencyKey };
  return journal.lock('capacity', async () => {
    const stored = await journal.read('DRAFT_PR_OPENED');
    const intent = await journal.read('DRAFT_CREATION_STARTED');
    if (intent && !stored && (intent.head !== progress.head || intent.tree !== progress.tree)) throw new Error('Draft creation intent differs');
    const observe = () => client.findOpenPullRequestByHead(find);
    let pr = intent && !stored ? await observe() : await remoteLifecycle(observe);
    if (stored && (!pr || stored.pullNumber !== pr.number || stored.nodeId !== pr.nodeId)) throw new Error('Existing Draft PR no longer matches');
    if (!pr) {
      if (intent) throw new Error('Draft creation could not be reconciled');
      if (!await remoteLifecycle(() => checkCapacity(context))) return null;
      if (!await hasCleanVerification(context)) throw new Error('Clean verification receipt unavailable');
      candidateCheckpoint();
      await journal.write('DRAFT_CREATION_STARTED', receipt(context));
      try {
        candidateCheckpoint();
        pr = await client.createDraftPullRequest({ ...target, title: `Upgrade ${input.candidate.packageName} to ${input.candidate.targetVersion}`,
          body: summary(context), headBranch: branch, baseBranch: input.repo.baseBranch });
      } catch {
        pr = await client.findOpenPullRequestByHead(find);
        if (!pr) throw new Error('Draft creation could not be reconciled');
      }
    }
    if (!samePr(context, pr, pr)) throw new Error('Unexpected Draft PR head');
    if (!stored) await journal.write('DRAFT_PR_OPENED', { ...receipt(context, progress), pullNumber: pr.number, nodeId: pr.nodeId });
    return pr;
  });
}

function samePr(context: Context, expected: GitHubPullRequest, observed: GitHubPullRequest) {
  return observed.nodeId === expected.nodeId && observed.number === expected.number && observed.open
    && observed.headBranch === context.branch && observed.baseBranch === context.input.repo.baseBranch && observed.headSha === context.progress.head;
}

async function reconcileVerifiedRepair(context: Context, used: number, verified: Record<string, unknown>) {
  const { input, journal, target, branch, cwd, git } = context;
  const { previous, previousTree, tree, fingerprint, candidateTestCount, priorAttempt } = verified;
  if (!isCommit(previous) || !isCommit(previousTree) || !isCommit(tree) || typeof fingerprint !== 'string' ||
    typeof priorAttempt !== 'number' || !Number.isInteger(priorAttempt) || priorAttempt < input.engineering.attempts || priorAttempt >= used ||
    verified.attemptsUsed !== used || (candidateTestCount !== null && (typeof candidateTestCount !== 'number' || !validCount(candidateTestCount)))) return false;
  const started = await journal.read(`REPAIR_STARTED-${priorAttempt}`);
  const base = await journal.read(`BRANCH_PUSHED-${priorAttempt}`);
  const draft = await journal.read('DRAFT_PR_OPENED');
  if (started?.head !== previous || started.tree !== previousTree || base?.head !== previous || base.tree !== previousTree ||
    typeof draft?.pullNumber !== 'number' || typeof draft.nodeId !== 'string') return false;
  const pr = await input.githubClient.getPullRequest({ ...target, pullNumber: draft.pullNumber });
  if (!pr.open || !pr.draft || pr.number !== draft.pullNumber || pr.nodeId !== draft.nodeId || pr.headBranch !== branch ||
    pr.baseBranch !== input.repo.baseBranch || pr.headSha !== previous || await git.remoteHead(cwd, branch, target) !== previous) return false;
  const repaired = cleanStage(verified.stage, 'REPAIRED_UPGRADE', !!input.probeManifest);
  if (input.probeManifest) await verifyArchivedProbe(input, input.probeManifest);
  if (typeof verified.dependencies !== 'string' || await installedDependencyFingerprint(cwd) !== verified.dependencies) return false;
  const local = await revision(cwd, branch);
  context.progress = { ...local, used, count: candidateTestCount, repaired };
  if (local.head === previous && (local.tree !== previousTree || await checkoutFingerprint(cwd, input.probeManifest) !== fingerprint)) return false;
  await assertAudit(context, local.head, false);
  candidateCheckpoint();
  Object.assign(context.progress, await commitVerifiedTree(cwd, branch, input.baseRef, tree, git, input.probeManifest, previous));
  if (input.initialFingerprint) context.progress.checkoutBinding = await checkoutFingerprint(cwd);
  await journal.write(`REPAIR_COMMITTED-${used}`, { ...receipt(context), previous });
  await savePush(context, previous);
  context.result.attemptsUsed = used;
  return true;
}

async function recoverProgress(context: Context): Promise<boolean> {
  const { input, journal, cwd, branch, git, target } = context;
  const minimum = input.engineering.attempts;
  for (let used = input.maxRetries; used >= minimum; used--) {
    const saved = await journal.read(`BRANCH_PUSHED-${used}`);
    const prepared = !saved && used > minimum ? await journal.read(`REPAIR_COMMITTED-${used}`) : undefined;
    // A later edit may still own the checkout. Do not skip its reservation to replay older progress.
    if (await journal.read(`REPAIR_STARTED-${used}`)) return false;
    const evidence = saved ?? prepared;
    if (!evidence) {
      const verified = used > minimum ? await journal.read(`REPAIR_VERIFIED-${used}`) : undefined;
      if (verified) return reconcileVerifiedRepair(context, used, verified);
      continue;
    }
    const local = await revision(cwd, branch);
    if (evidence.head !== local.head || evidence.tree !== local.tree || evidence.attemptsUsed !== used
      || !await cleanCheckout(cwd, local.head, input.probeManifest)) return false;
    let checkoutBinding: string | undefined;
    if (input.initialFingerprint) {
      checkoutBinding = await checkoutFingerprint(cwd);
      if (evidence.checkoutBinding !== checkoutBinding || !await probeIntact(cwd, input.probeManifest)) return false;
      context.result.checkoutBinding = checkoutBinding;
    }
    if (saved && await remoteLifecycle(() => git.remoteHead(cwd, branch, target)) !== local.head) return false;
    const count = evidence.candidateTestCount;
    if (count !== null && (typeof count !== 'number' || !validCount(count))) return false;
    context.progress = { ...local, used, count, ...(checkoutBinding ? { checkoutBinding } : {}),
      ...(used > minimum ? { repaired: { stage: 'REPAIRED_UPGRADE', classification: 'CLEAN_UPGRADE', existingTestsPassed: true,
        probeTestsPassed: !!input.probeManifest, normalizedDiffSummary: 'Previously verified; detailed evidence was not checkpointed.', durationMs: 0 } } : {}) };
    if (prepared) {
      if (typeof prepared.previous !== 'string' || !isCommit(prepared.previous)) return false;
      const draft = await journal.read('DRAFT_PR_OPENED');
      if (typeof draft?.pullNumber !== 'number' || typeof draft.nodeId !== 'string') return false;
      const pr = await input.githubClient.getPullRequest({ ...target, pullNumber: draft.pullNumber });
      if (!pr.open || !pr.draft || pr.number !== draft.pullNumber || pr.nodeId !== draft.nodeId || pr.headBranch !== branch ||
        pr.baseBranch !== input.repo.baseBranch || (pr.headSha !== prepared.previous && pr.headSha !== local.head)) return false;
      await assertAudit(context, local.head, false);
      await savePush(context, prepared.previous);
    }
    if (saved && !await hasCleanVerification(context)) return false;
    context.result.headSha = local.head;
    context.result.attemptsUsed = used;
    return true;
  }
  if (await journal.read(`REPAIR_STARTED-${minimum}`)) return false;
  const raw = input.engineering.status === 'CLEAN_UPGRADE';
  if (input.stageBinding.kind === 'commit') {
    if (context.progress.head !== input.stageBinding.sha || context.progress.head === input.baseRef
      || !await cleanCheckout(cwd, context.progress.head, input.probeManifest)) return false;
    await assertAudit(context, context.progress.head, raw);
  } else {
    const local = await commitVerified(context, { tree: input.stageBinding.sha, raw, initial: true });
    Object.assign(context.progress, local);
  }
  await engineerGit(cwd, 'merge-base', '--is-ancestor', input.baseRef, context.progress.head);
  if (input.initialFingerprint) context.progress.checkoutBinding = await checkoutFingerprint(cwd);
  const existing = await remoteLifecycle(() => input.githubClient.findOpenPullRequestByHead({
    ...target, headBranch: branch, idempotencyKey: input.candidate.idempotencyKey }));
  if (existing && !samePr(context, existing, existing)) return false;
  await savePush(context, null);
  return true;
}

class RemoteLifecycleFailure extends Error {}

async function remoteLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  candidateCheckpoint();
  try { return await operation(); }
  catch {
    candidateCheckpoint();
    throw new RemoteLifecycleFailure('Remote verification read failed');
  }
}

async function poll(context: Context, pr: GitHubPullRequest) {
  const { input, progress } = context;
  return remoteLifecycle(() => pollSonarPullRequestGate({ ...input.polling, client: input.sonarClient, projectKey: input.repo.sonarProjectKey,
    pullRequest: String(pr.number), expectedHeadSha: progress.head, redact: context.redact }));
}

async function repair(context: Context, pr: GitHubPullRequest, sonar: SonarPrGateSnapshot): Promise<LifecycleStatus | undefined> {
  const { input, progress, journal, cwd } = context;
  const phase = `REPAIR_STARTED-${progress.used}`;
  if (await journal.read(phase)) return 'RECOVERY_REQUIRED';
  const conditions: SonarFailingCondition[] = sonar.conditions.filter(({ status }) => status === 'ERROR').map(({ metricKey, comparator, actualValue, errorThreshold }) => ({
    metricKey, ...(comparator === 'GT' || comparator === 'LT' ? { comparator } : {}),
    ...(actualValue === undefined ? {} : { actualValue }), ...(errorThreshold === undefined ? {} : { errorThreshold }),
  }));
  const latest = await remoteLifecycle(() => input.githubClient.getPullRequest({ ...context.target, pullNumber: pr.number }));
  if (!conditions.length || !latest.draft || !samePr(context, pr, latest)) {
    return 'KEPT_DRAFT_SONAR_FAILED';
  }
  const bounded = (text: string, max = 120) => context.redact(text).slice(0, max);
  const issueEvidence = sonar.issues.slice(0, 12).map(({ key, rule, component, line }) => ({
    key: bounded(key), rule: bounded(rule), component: bounded(component, 240), line: line ?? null,
  }));
  if (sonar.analyzedHeadSha === progress.head) context.result.sonarComparison = {
    originalHead: progress.head, attempt: progress.used + 1,
    conditions: conditions.slice(0, 10).map(condition => `${bounded(condition.metricKey)}: ${bounded(condition.actualValue ?? 'unknown')} (threshold ${bounded(condition.errorThreshold ?? 'unknown')})`),
    issues: issueEvidence.map(({ rule, key }) => ({ rule, key, disposition: 'unverified' })),
  };
  candidateCheckpoint();
  await journal.write(phase, { ...receipt(context), ownerPid: process.pid, ...await captureProcessIdentity(),
    analysisHead: sonar.analyzedHeadSha, issues: issueEvidence, conditions: conditions.slice(0, 10).map(condition => ({
      metricKey: bounded(condition.metricKey), actualValue: bounded(condition.actualValue ?? ''),
      errorThreshold: bounded(condition.errorThreshold ?? ''), comparator: condition.comparator ?? null,
    })) });
  let fingerprint: string | undefined;
  const step: EngineerStep = async (_phase, attempt, execute) => {
    const observed = await execute(async (childPid, windowsJob) => {
      await journal.write(`REPAIR_CHILD-${attempt}`, { ...receipt(context), childPid, ...await captureProcessIdentity(childPid),
        ...(windowsJob ? { windowsJob: { ...windowsJob } } : {}) }, true);
    }, async () => {
      await journal.write(`REPAIR_VERIFICATION_STARTED-${attempt}`, { ...receipt(context) }, true);
    });
    if (observed.status === 'SONAR_REPAIRED') {
      fingerprint = await checkoutFingerprint(cwd, input.probeManifest);
      progress.count = observed.candidateTestCount ?? null;
    }
    await journal.write(`REPAIR_ATTEMPT-${attempt}`, { ...receipt(context), attempt, outcome: observed.status,
      invoked: observed.invoked === true, violations: observed.audit?.violations.map(({ code }) => code) ?? [] });
    return observed;
  };
  const executor = input.tirionExecutor ?? input.executor;
  const result = await runSonarGateRepairLoop({ ...input, draftHead: progress.head, attemptsUsed: progress.used, conditions,
    issues: sonar.issues, redactEvidence: context.redact, ...(executor ? { executor } : {}) }, step);
  const previous = progress.head;
  const previousTree = progress.tree;
  const priorAttempt = progress.used;
  progress.used += result.attempts;
  context.result.attemptsUsed = progress.used;
  if (result.status === 'CHEAT_ABORT') return 'CHEAT_ABORT';
  if (result.status === 'RECOVERY_REQUIRED' || result.status === 'CHECKPOINT_FAILED') return 'RECOVERY_REQUIRED';
  if (result.status !== 'SONAR_REPAIRED' || !fingerprint || !result.attempts || progress.used > input.maxRetries) return 'KEPT_DRAFT_SONAR_FAILED';
  progress.repaired = cleanStage(result.stageCResult, 'REPAIRED_UPGRADE', !!input.probeManifest);
  const checkpoint = getOmegaCheckpointFile(input.runtime);
  if (!checkpoint) return 'RECOVERY_REQUIRED';
  const tree = await previewTree(cwd, dirname(checkpoint), input.probeManifest);
  if (await checkoutFingerprint(cwd, input.probeManifest) !== fingerprint) return 'RECOVERY_REQUIRED';
  await journal.write(`REPAIR_VERIFIED-${progress.used}`, { ...receipt(context), previous, previousTree, priorAttempt, tree, fingerprint,
    dependencies: (await installedDependencyFingerprint(cwd)) ?? null,
    stage: { ...progress.repaired, normalizedDiffSummary: 'Repair verified before commit' } });
  candidateCheckpoint();
  Object.assign(progress, await commitVerified(context, { fingerprint, tree }));
  if (input.initialFingerprint) progress.checkoutBinding = await checkoutFingerprint(cwd);
  await journal.write(`REPAIR_COMMITTED-${progress.used}`, { ...receipt(context), previous });
  await savePush(context, previous);
  delete context.result.sonarSnapshot;
  const body = summary(context);
  await updateDraftBody(context, pr, 'repair', body);
  return undefined;
}

async function updateDraftBody(context: Context, pr: GitHubPullRequest, purpose: 'repair' | 'review', body: string) {
  const { input, progress, target, journal } = context;
  const phase = `${purpose}-${progress.used}`;
  const intent = await journal.read(`PR_BODY_STARTED-${phase}`);
  const done = await journal.read(`PR_BODY_UPDATED-${phase}`);
  const bodyDigest = sha256(body);
  if (intent && !done) throw new Error('Draft body update remains unconfirmed');
  if (done) {
    if (done.head !== progress.head || done.pullNumber !== pr.number || done.nodeId !== pr.nodeId || done.bodyDigest !== bodyDigest) {
      throw new Error('Draft body evidence has changed');
    }
    return;
  }
  candidateCheckpoint();
  const evidence = { ...receipt(context), pullNumber: pr.number, nodeId: pr.nodeId, bodyDigest };
  await journal.write(`PR_BODY_STARTED-${phase}`, evidence);
  candidateCheckpoint();
  await input.githubClient.updatePullRequestBody({ ...target, pullNumber: pr.number, expectedHeadSha: progress.head, body });
  await journal.write(`PR_BODY_UPDATED-${phase}`, evidence);
}

async function reviewAndPromote(context: Context, pr: GitHubPullRequest, sonar: SonarPrGateSnapshot): Promise<LifecycleStatus> {
  const { input, progress, journal, target, result } = context;
  const client = input.githubClient;
  const prTarget = { ...target, pullNumber: pr.number };
  let snapshot: ReviewSnapshot | undefined;
  const stageC = progress.repaired ?? input.engineering.stageCResult;
  result.reviewResult = await reviewMigration({ ...input, headSha: progress.head, stageAResult: input.baseline.result,
    ...(input.engineering.stageBResult ? { stageBResult: input.engineering.stageBResult } : {}), ...(stageC ? { stageCResult: stageC } : {}),
    stageBinding: { kind: 'tree', sha: progress.tree, ...(input.probeManifest ? { probeSha256: input.probeManifest.probeSha256 } : {}) },
    candidateTestCount: progress.count, draftPrNumber: pr.number, sonarIssues: sonar.issues,
    sonarGate: { status: 'OK', headSha: progress.head, projectKey: input.repo.sonarProjectKey, pullRequestNumber: pr.number },
    redactEvidence: context.redact,
    ...(input.omegaRunner ? { runner: input.omegaRunner } : {}),
  }, (value) => { snapshot = value; });
  await journal.write('REVIEW_COMPLETED', { ...receipt(context), decision: result.reviewResult.decision,
    blockingCodes: result.reviewResult.blockingCodes, eligibleAtObservation: result.reviewResult.canPromoteToReady }, true);
  candidateCheckpoint();
  if (!result.reviewResult.canPromoteToReady || result.reviewResult.verifiedHeadSha !== progress.head || !snapshot) {
    if (result.reviewResult.blockingCodes.includes('MODEL_TIMEOUT') || result.reviewResult.blockingCodes.includes('MODEL_CANCELLED')) return 'KEPT_DRAFT_REVIEW_REJECTED';
  }
  const beforeUpdate = await remoteLifecycle(() => client.getPullRequest(prTarget));
  if (!samePr(context, pr, beforeUpdate) || !beforeUpdate.draft) return 'KEPT_DRAFT_HEAD_DRIFT';
  const body = summary(context);
  await updateDraftBody(context, pr, 'review', body);
  if (!result.reviewResult.canPromoteToReady || result.reviewResult.verifiedHeadSha !== progress.head || !snapshot) return 'KEPT_DRAFT_REVIEW_REJECTED';
  const fresh = await poll(context, pr);
  result.sonarSnapshot = fresh;
  if (fresh.status !== 'OK' || !fresh.matchesExpectedHead || fresh.analyzedHeadSha !== progress.head) {
    return fresh.status === 'ERROR' ? 'KEPT_DRAFT_SONAR_FAILED' : 'KEPT_DRAFT_SONAR_TIMEOUT';
  }
  if (!await reviewSnapshotMatches(snapshot)) return 'KEPT_DRAFT_HEAD_DRIFT';
  return promote(context, pr);
}

async function promote(context: Context, pr: GitHubPullRequest): Promise<LifecycleStatus> {
  const { input, target, progress, result, journal } = context;
  const client = input.githubClient;
  const before = await remoteLifecycle(() => client.getPullRequest({ ...target, pullNumber: pr.number }));
  if (!samePr(context, pr, before) || !before.draft) return 'KEPT_DRAFT_HEAD_DRIFT';
  if (!await hasCleanVerification(context)) return 'RECOVERY_REQUIRED';
  const intent = { ...receipt(context), pullNumber: pr.number, nodeId: pr.nodeId,
    sonarHead: result.sonarSnapshot?.analyzedHeadSha ?? null,
    ...(result.sonarSnapshot?.newIssuesCount === undefined ? {} : { sonarNewIssuesCount: result.sonarSnapshot.newIssuesCount }),
    reviewHead: result.reviewResult?.verifiedHeadSha ?? null,
    reviewClassification: result.reviewResult?.verdict?.classification ?? null, reviewConfidence: result.reviewResult?.verdict?.confidence ?? null };
  // Reserve before calling GitHub: a lost response must not cause another mutation.
  candidateCheckpoint();
  await journal.write('PR_PROMOTION_STARTED', intent);
  let ready: Awaited<ReturnType<GitHubPrClient['markPullRequestReadyForReview']>>;
  try { candidateCheckpoint(); ready = await client.markPullRequestReadyForReview({ nodeId: pr.nodeId }); }
  catch { delete result.pullRequest; return 'PROMOTION_STATE_UNCERTAIN'; }
  if (ready.draft !== false) return 'PROMOTION_STATE_UNCERTAIN';
  result.pullRequest = { ...before, headSha: ready.headSha, draft: false };
  if (ready.headSha !== progress.head) {
    try {
      // A proven stale promotion must be compensated even if the execution budget just expired.
      const rollback = await candidateBudget.run(undefined, () => client.convertPullRequestToDraft({ nodeId: pr.nodeId }));
      if (!rollback.draft) return 'PROMOTION_STATE_UNCERTAIN';
      result.pullRequest = { ...pr, headSha: rollback.headSha, draft: true };
      return 'KEPT_DRAFT_HEAD_DRIFT';
    } catch { return 'PROMOTION_STATE_UNCERTAIN'; }
  }
  await journal.write('PR_PROMOTED', intent);
  return 'PROMOTED_READY';
}

function restorePromotionEvidence(result: PrLifecycleResult, receipt: Record<string, unknown>, head: string): void {
  // Historical evidence for a PR already Ready on this exact head; never permission to promote a Draft.
  if (receipt.sonarHead === head) {
    const count = receipt.sonarNewIssuesCount;
    result.sonarSnapshot = { status: 'OK', analyzedHeadSha: head, matchesExpectedHead: true, conditions: [], issues: [],
      ...(typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? { newIssuesCount: count } : {}) };
  }
  const classification = REVIEW_OUTCOMES.find(value => value === receipt.reviewClassification);
  const confidence = receipt.reviewConfidence;
  if (receipt.reviewHead === head && classification && typeof confidence === 'number' && confidence >= 0 && confidence <= 1) {
    result.reviewResult = { decision: 'APPROVE', deterministicGatePassed: true, canPromoteToReady: true, verifiedHeadSha: head,
      llmInvoked: true, findings: [], blockingCodes: [], verdict: { classification, confidence, evidence: [], repairGuidance: null, deferReason: null } };
  }
}

async function lifecycle(context: Context): Promise<LifecycleStatus> {
  try {
    if (!await recoverProgress(context)) return 'RECOVERY_REQUIRED';
  } catch (error) {
    // Remote reads have no writer to reconcile. An unconfirmed push or local observation does.
    if (!(error instanceof RemoteLifecycleFailure)) return 'RECOVERY_REQUIRED';
    return isolateReadFailure(context);
  }
  const { input, target, journal, result, progress } = context;
  const draft = await openDraft(context);
  if (!draft) return 'WIP_LIMIT';
  result.pullRequest = draft;
  const intent = await journal.read('PR_PROMOTION_STARTED');
  if (!draft.draft) {
    const promoted = await journal.read('PR_PROMOTED');
    const reconciled = promoted ? undefined : await journal.read('PR_READY_RECONCILED');
    const evidence = promoted ?? reconciled ?? intent;
    if (evidence?.head !== progress.head || evidence.head !== draft.headSha || evidence.pullNumber !== draft.number || evidence.nodeId !== draft.nodeId) {
      return 'PROMOTION_STATE_UNCERTAIN';
    }
    if (!promoted && !reconciled) {
      if (evidence.sonarHead !== progress.head || evidence.reviewHead !== progress.head || evidence.reviewClassification !== 'NOISE_FALSE_POSITIVE') {
        return 'PROMOTION_STATE_UNCERTAIN';
      }
      const fresh = await poll(context, draft);
      if (fresh.status !== 'OK' || !fresh.matchesExpectedHead || fresh.analyzedHeadSha !== progress.head) return 'PROMOTION_STATE_UNCERTAIN';
      const confirmed = await remoteLifecycle(() => input.githubClient.getPullRequest({ ...target, pullNumber: draft.number }));
      if (confirmed.draft || !samePr(context, draft, confirmed)) return 'PROMOTION_STATE_UNCERTAIN';
      // An exact-head Ready observation cannot establish who performed the transition.
      await journal.write('PR_READY_RECONCILED', { ...receipt(context), pullNumber: draft.number, nodeId: draft.nodeId,
        sonarHead: progress.head, reviewHead: progress.head, reviewClassification: 'NOISE_FALSE_POSITIVE',
        reviewConfidence: typeof evidence.reviewConfidence === 'number' ? evidence.reviewConfidence : null,
        ...(fresh.newIssuesCount === undefined ? {} : { sonarNewIssuesCount: fresh.newIssuesCount }) });
      restorePromotionEvidence(result, evidence, draft.headSha);
      result.sonarSnapshot = fresh;
      result.pullRequest = confirmed;
      return 'PROMOTED_READY';
    }
    restorePromotionEvidence(result, evidence, draft.headSha);
    return 'PROMOTED_READY';
  }
  if (intent) return 'PROMOTION_STATE_UNCERTAIN';
  if (await hasPendingDraftBody(context)) return 'RECOVERY_REQUIRED';
  for (let cycle = 0; cycle <= input.maxRetries; cycle++) {
    const pr = await remoteLifecycle(() => input.githubClient.getPullRequest({ ...target, pullNumber: draft.number }));
    if (!samePr(context, draft, pr) || !pr.draft) return 'KEPT_DRAFT_HEAD_DRIFT';
    result.pullRequest = pr;
    const sonar = await poll(context, pr);
    result.sonarSnapshot = sonar;
    if (sonar.status === 'TIMEOUT' || sonar.status === 'NONE' || sonar.analyzedHeadSha !== progress.head || !sonar.matchesExpectedHead) {
      return 'KEPT_DRAFT_SONAR_TIMEOUT';
    }
    await journal.write('SONAR_VERIFIED', { ...receipt(context), sonarStatus: sonar.status, pullNumber: pr.number,
      analysisHead: sonar.analyzedHeadSha }, true);
    if (progress.repaired) await journal.write(`REPAIR_SONAR_VERIFIED-${progress.used}`, {
      ...receipt(context), sonarStatus: sonar.status, analysisHead: progress.head,
      remainingIssueKeys: sonar.issues.slice(0, 12).map(issue => context.redact(issue.key).slice(0, 120)),
    }, true);
    if (sonar.status === 'OK') return reviewAndPromote(context, pr, sonar);
    if (progress.used >= input.maxRetries) return 'KEPT_DRAFT_SONAR_FAILED';
    const stop = await repair(context, pr, sonar);
    if (stop) return stop;
  }
  return 'KEPT_DRAFT_SONAR_FAILED';
}

async function hasPendingDraftBody({ journal, progress }: Context) {
  for (const purpose of ['repair', 'review']) {
    const suffix = `${purpose}-${progress.used}`;
    if (await journal.read(`PR_BODY_STARTED-${suffix}`) && !await journal.read(`PR_BODY_UPDATED-${suffix}`)) return true;
  }
  return false;
}

async function isolateReadFailure(context: Context): Promise<LifecycleStatus> {
  const { journal, result, cwd, progress, input } = context;
  if (await journal.read('PR_PROMOTION_STARTED')) return 'PROMOTION_STATE_UNCERTAIN';
  const stored = await journal.read('DRAFT_PR_OPENED');
  if (await hasPendingDraftBody(context)) return 'RECOVERY_REQUIRED';
  if (!stored && await journal.read('DRAFT_CREATION_STARTED')) return 'RECOVERY_REQUIRED';
  if (!await cleanCheckout(cwd, progress.head, input.probeManifest)) return 'RECOVERY_REQUIRED';
  const fingerprint = await checkoutFingerprint(cwd);
  if (result.checkoutBinding && result.checkoutBinding !== fingerprint) return 'RECOVERY_REQUIRED';
  result.checkoutBinding = fingerprint;
  result.headSha = progress.head;
  return stored || result.pullRequest ? 'KEPT_DRAFT_REMOTE_READ_FAILED' : 'REMOTE_READ_FAILED';
}

async function runLifecycle(context: Context): Promise<LifecycleStatus> {
  try { return await lifecycle(context); }
  catch (error) {
    if (error instanceof RemoteLifecycleFailure) return isolateReadFailure(context);
    if (error instanceof ExecutionStopped && error.reason === 'CANDIDATE_TIMEOUT' && context.result.pullRequest?.draft &&
      context.result.checkoutBinding && !await context.journal.read('PR_PROMOTION_STARTED') &&
      !await hasPendingDraftBody(context) &&
      !await context.journal.read(`REPAIR_STARTED-${context.progress.used}`)) {
      await candidateBudget.run(undefined, async () => {
        if (!await cleanCheckout(context.cwd, context.progress.head, context.input.probeManifest) ||
          await checkoutFingerprint(context.cwd) !== context.result.checkoutBinding) throw new Error('Checkout drift after deadline');
      });
      return 'CANDIDATE_TIMEOUT';
    }
    return 'RECOVERY_REQUIRED';
  }
}

export async function runPrLifecycleWorkflow(input: PrLifecycleInput): Promise<PrLifecycleResult> {
  const result: PrLifecycleResult = { status: 'INVALID_HANDOFF', headSha: null, attemptsUsed: 0 };
  let validated: ReturnType<typeof validate>;
  try { validated = validate(input); }
  catch { return result; }
  try {
    const polling = resolveSonarPolling(input.polling);
    const { cwd } = await authorizeWorktree(input.worktreePath, input.repo, input.baseRef);
    const { target, branch } = validated;
    const local = await revision(cwd, branch);
    const identity = JSON.stringify([targetKey(target), branch]);
    const handoff = sha256(JSON.stringify([input.baseRef, input.stageBinding, input.maxRetries, input.engineering.attempts,
      input.baselineTestCount, input.candidateTestCount, input.probeManifest, input.baseline.result, input.baseline.testCommand,
      input.baseline.probeCommandArgs, input.baseline.normalizedOutput, input.migrationPlan, input.engineering.stageBResult, input.engineering.stageCResult,
      ...(input.initialFingerprint ? [input.initialFingerprint] : [])]));
    const journal = await lifecycleJournal(input.runtime, [cwd, input.repo.localPath], identity, handoff);
    const redactEvidence = reviewRedactor(input, input.runtime);
    const redact = (text: string) => redactEvidence(input.githubClient.redact(redactSonarQubeCredential(input.sonarClient, text)));
    if (redact(input.candidate.idempotencyKey) !== input.candidate.idempotencyKey || redact(branch) !== branch) return result;
    const context: Context = { input: { ...input, polling: { ...input.polling, ...polling } },
      ...validated, cwd, journal, git: input.gitOps ?? defaultLifecycleGit, redact, result,
      progress: { ...local, used: input.engineering.attempts, count: input.candidateTestCount ?? null } };
    result.attemptsUsed = context.progress.used;
    result.status = await journal.lock('lifecycle', () => journal.lockCheckout(cwd, () => runLifecycle(context)));
  } catch {
    result.status = 'RECOVERY_REQUIRED';
  }
  return result;
}
