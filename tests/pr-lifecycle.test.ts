import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reviewerCitation } from './fixtures/reviewer-evidence.js';
import type { PassingUpgradeStage } from './fixtures/reviewer-evidence.js';
import { sha256 } from '../src/agents/analyst-safety.js';
import { runCommand } from '../src/engine/process-runner.js';
import { ProcessTerminationUnconfirmed } from '../src/engine/process-tree.js';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { readStageAOutput, runStageA, runStageB } from '../src/engine/stage-runner.js';
import { analystEvidenceNormalizer } from '../src/agents/migration-analyst.js';
import { BRANCH_PREFIX, upgradeKey } from '../src/engine/upgrade-identity.js';
import { createGitHubPrClient } from '../src/integrations/github-pr.js';
import { createOmegaRuntime, getOmegaCheckpointFile } from '../src/integrations/omega-runtime.js';
import type { OmegaPromptRunner } from '../src/integrations/omega-runtime.js';
import { createSonarQubeClient } from '../src/integrations/sonarqube-client.js';
import { pollSonarPullRequestGate } from '../src/integrations/sonarqube-pr-poller.js';
import { defaultLifecycleGit, readRemoteHead } from '../src/workflows/pr-lifecycle-git.js';
import { checkoutMutationLeasePath, lifecycleJournal } from '../src/workflows/pr-lifecycle-journal.js';
import { verifyCleanCommit } from '../src/workflows/clean-verification.js';
import { createLockedProbeManifest } from '../src/engine/probe-lock.js';
import { runPrLifecycleWorkflow } from '../src/workflows/pr-lifecycle.js';
import type { PrLifecycleInput } from '../src/workflows/pr-lifecycle.js';

const githubToken = 'fixture-github-token-not-for-output';
const sonarToken = 'fixture-sonar-token-not-for-output';
const oldHead = '1'.repeat(40);
const newHead = '2'.repeat(40);
const target = { owner: 'Fixture', repo: 'widget-app' };
const projectKey = 'fixture-app';
const date = '2026-01-01T01:02:03Z';
const condition = { status: 'ERROR', metricKey: 'new_coverage', comparator: 'LT', actualValue: '49', errorThreshold: '80' };
const response = (data: unknown) => Response.json(data);
const approved = { decision: 'APPROVE', verdict: { classification: 'NOISE_FALSE_POSITIVE', confidence: 0.95, evidence: [], repairGuidance: null, deferReason: null }, findings: [] };

function approvalRunner(stage: PassingUpgradeStage): OmegaPromptRunner {
  return async (_agent, prompt) => ({ content: JSON.stringify({ ...approved,
    verdict: { ...approved.verdict, evidence: [reviewerCitation(prompt, stage, 'suite-only')] } }) });
}

function clock(timeoutMs = 50, pollIntervalMs = 5) {
  let tick = 0;
  return { now: () => tick, sleep: async (ms: number) => { tick += ms; }, pollIntervalMs, timeoutMs };
}

function sonarMock(head: () => Promise<string>, fail: (sha: string) => boolean = () => false) {
  const fetchImpl = vi.fn<typeof fetch>(async (url, options) => {
    const address = new URL(String(url));
    expect(address.origin).toBe('https://sonarcloud.io');
    expect(options?.redirect).toBe('error');
    expect(new Headers(options?.headers).get('Authorization')).toBe(`Bearer ${sonarToken}`);
    const sha = await head();
    const status = fail(sha) ? 'ERROR' : 'OK';
    switch (address.pathname) {
      case '/api/project_pull_requests/list':
        expect(address.searchParams.get('project')).toBe(projectKey);
        return response({ pullRequests: [{ key: '7', branch: 'upgrade', commitSha: sha, analysisDate: date, status: { qualityGateStatus: status } }] });
      case '/api/qualitygates/project_status':
        expect(address.searchParams.get('pullRequest')).toBe('7');
        return response({ projectStatus: { status, conditions: status === 'ERROR' ? [condition] :
          [{ status: 'OK', metricKey: 'new_violations', actualValue: '1' }] } });
      case '/api/issues/search':
        expect(address.searchParams.get('pullRequest')).toBe('7');
        return response({ paging: { total: 1 }, issues: [{ key: 'issue', component: 'fixture:app.mjs', rule: 'fixture:coverage', message: sonarToken }] });
      default: throw new Error('Unexpected Sonar route');
    }
  });
  return { client: createSonarQubeClient({ token: sonarToken, fetchImpl }), fetchImpl };
}

function githubMock(head: () => Promise<string>, branch: string, options: { drift?: boolean; incomplete?: boolean; occupied?: boolean } = {}) {
  const bodies: string[] = [];
  const calls = { create: 0, promote: 0, rollback: 0 };
  let draft = true;
  const fullName = `${target.owner}/${target.repo}`;
  const shape = (sha: string, body: string, number = 7, ref = branch) => ({
    number, node_id: `PR_${number}`, html_url: githubToken, state: 'open', draft, body,
    head: { ref, sha, repo: { full_name: fullName } }, base: { ref: 'main', repo: { full_name: fullName } },
  });
  const fetchImpl = vi.fn<typeof fetch>(async (url, request) => {
    const address = new URL(String(url));
    expect(address.origin).toBe('https://api.github.com');
    expect(request?.redirect).toBe('error');
    expect(new Headers(request?.headers).get('Authorization')).toBe(`Bearer ${githubToken}`);
    const payload = JSON.parse(typeof request?.body === 'string' ? request.body : '{}') as { body?: string; draft?: boolean; query?: string };
    const sha = await head();
    if (address.pathname === '/graphql') {
      const ready = 'markPullRequestReadyForReview';
      if (payload.query?.includes(ready)) {
        calls.promote++;
        draft = options.incomplete === true;
        return response({ data: { [ready]: { pullRequest: { isDraft: draft, headRefOid: options.drift ? oldHead : sha } } } });
      }
      calls.rollback++;
      draft = true;
      return response({ data: { convertPullRequestToDraft: { pullRequest: { isDraft: true, headRefOid: oldHead } } } });
    }
    if (request?.method === 'POST') {
      expect(payload.draft).toBe(true);
      calls.create++;
      bodies.push(payload.body ?? '');
      return response(shape(sha, bodies.at(-1) ?? ''));
    }
    if (address.pathname.endsWith('/7')) {
      if (request?.method === 'PATCH') bodies.push(payload.body ?? '');
      return response(shape(sha, bodies.at(-1) ?? ''));
    }
    if (options.occupied && !address.searchParams.has('head')) {
      return response([8, 9, 10].map((number) => shape(sha, '', number, `${BRANCH_PREFIX}existing-${number}`)));
    }
    return response(bodies.length ? [shape(sha, bodies.at(-1) ?? '')] : []);
  });
  return { client: createGitHubPrClient({ token: githubToken, fetchImpl }), bodies, calls, fetchImpl };
}

async function commit(path: string, ...files: string[]) {
  await engineerGit(path, 'add', ...(files.length ? ['--', ...files] : ['--all']));
  await engineerGit(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'fixture');
  return (await engineerGit(path, 'rev-parse', 'HEAD')).trim();
}

async function fixture(root: string, withProbe = false) {
  const source = join(root, 'source');
  const bare = join(root, 'remote.git');
  const worktreePath = join(root, 'upgrade');
  await mkdir(source);
  await engineerGit(source, 'init', '-b', 'main');
  await engineerGit(source, 'init', '--bare', bare);
  await engineerGit(source, 'remote', 'add', 'origin', bare);
  const install = (version: string) => JSON.stringify({ dependencies: { widget: version } });
  const lock = (version: string) => JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { widget: version } }, 'node_modules/widget': { version },
  } });
  await writeFile(join(source, 'package.json'), install('1.0.0'));
  await writeFile(join(source, 'package-lock.json'), lock('1.0.0'));
  await writeFile(join(source, 'app.mjs'), 'export const answer = 42;\n');
  await writeFile(join(source, 'suite.mjs'), 'import { answer } from "./app.mjs"; if (answer !== 42) process.exit(1); console.log("Tests: 3 passed");\n');
  const baseRef = await commit(source);
  const idempotencyKey = upgradeKey('fixture', 'widget', '2.0.0');
  const branch = `${BRANCH_PREFIX}${idempotencyKey.slice(4)}`;
  await engineerGit(source, 'worktree', 'add', '-b', branch, worktreePath, baseRef);
  const repo = { id: 'fixture', name: 'Fixture', localPath: source, repoUrl: 'https://github.com/Fixture/widget-app', baseBranch: 'main',
    testCommand: `"${process.execPath}" suite.mjs`, sonarProjectKey: projectKey, maxOpenPrs: 3 };
  const candidate = { repoId: repo.id, idempotencyKey, packageName: 'widget', currentVersion: '1.0.0', targetVersion: '2.0.0',
    semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 1 };
  const probePath = '.nightshift/probes/verification.test.mjs';
  const names = ['original behavior'];
  const probeCommand = withProbe ? [process.execPath, '--test', '--test-reporter=tap', probePath] as const : undefined;
  const probeFile = join(worktreePath, probePath);
  if (withProbe) {
    await mkdir(dirname(probeFile), { recursive: true });
    await writeFile(probeFile, `import { test } from 'node:test';
import { strictEqual } from 'node:assert';
import { answer } from '../../app.mjs';
test('original behavior', () => strictEqual(answer, 42));\n`);
  }
  const stageA = await runStageA(worktreePath, repo, probeCommand, withProbe ? names : undefined);
  const normalizeEvidence = analystEvidenceNormalizer(text => text);
  const baseline = withProbe ? { ...stageA, normalizeEvidence,
    normalizedOutput: readStageAOutput(stageA, worktreePath, normalizeEvidence)!.normalizedOutput } : stageA;
  const probeManifest = withProbe ? await createLockedProbeManifest(worktreePath, idempotencyKey, probePath, names) : undefined;
  const ok = { exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 0 };
  const installLock = async () => { await writeFile(join(worktreePath, 'package-lock.json'), lock('2.0.0')); return ok; };
  const raw = withProbe ? await runStageB(worktreePath, repo, candidate, baseline, probeCommand, installLock) : undefined;
  if (withProbe) expect(raw).toMatchObject({ classification: 'CLEAN_UPGRADE', probeTestsPassed: true });
  else {
    await writeFile(join(worktreePath, 'package.json'), install('2.0.0'));
    await installLock();
  }
  const initial = await commit(worktreePath, 'package.json', 'package-lock.json');
  const runtime = await createOmegaRuntime({ omegaStateDir: join(root, 'state'), nightshiftLlmApiKey: 'fixture-omega-token',
    nightshiftLlmBaseUrl: 'https://example.invalid/v1', nightshiftLlmModel: 'offline' });
  const head = async () => await readRemoteHead(worktreePath, branch) ?? initial;
  const github = githubMock(head, branch);
  const sonar = sonarMock(head);
  const omegaRunner = vi.fn<OmegaPromptRunner>(approvalRunner('RAW_UPGRADE'));
  const push = vi.fn(async (cwd: string, ref: string, sha: string) => { await engineerGit(cwd, 'push', 'origin', `${sha}:refs/heads/${ref}`); });
  const input: PrLifecycleInput = {
    runtime, repo, worktreePath, baseRef, baseline, maxRetries: 1, baselineTestCount: 3, candidateTestCount: 3,
    cleanInstaller: async () => ({ exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 0 }),
    candidate, ...(probeManifest ? { probeManifest } : {}),
    migrationPlan: { idempotencyKey, shouldDefer: false, deferReason: null, sonarRiskNotes: [], affectedFiles: ['app.mjs'], breakingChanges: [githubToken, sonarToken] },
    engineering: { status: 'CLEAN_UPGRADE', attempts: 0,
      stageBResult: raw?.classification === 'CLEAN_UPGRADE' ? raw : { stage: 'RAW_UPGRADE', classification: 'CLEAN_UPGRADE', existingTestsPassed: true,
        probeTestsPassed: false, normalizedDiffSummary: githubToken, durationMs: 1 },
      antiCheatReport: { passed: true, violations: [], checkedFiles: [] } },
    stageBinding: { kind: 'commit', sha: initial, ...(probeManifest ? { probeSha256: probeManifest.probeSha256 } : {}) }, managedRepositories: [target],
    githubClient: github.client, sonarClient: sonar.client, polling: clock(15_000, 2500), omegaRunner,
    gitOps: { remoteHead: readRemoteHead, push, commit: async (path) => {
      await engineerGit(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'verified repair');
    } },
  };
  return { input, branch, github, sonar, initial, head, push, omegaRunner };
}

describe('offline PR lifecycle', { timeout: 120_000 }, () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nightshift-pr ')); });
  afterEach(async () => { await rm(root, { recursive: true, maxRetries: 3, retryDelay: 100 }); });

  it('rejects a proposed tree mismatch before installation', async () => {
    const { input, initial } = await fixture(root);
    const wrongTree = (await engineerGit(input.worktreePath, 'rev-parse', `${input.baseRef}^{tree}`)).trim();
    const installer = vi.fn(input.cleanInstaller!);
    await expect(verifyCleanCommit(input, initial, wrongTree, async () => {}, installer)).rejects.toThrow('MATERIALIZE');
    expect(installer).not.toHaveBeenCalled();
  });

  it('blocks a direct lifecycle caller supplying a forged verifier when clean installation fails', async () => {
    const { input, push, github } = await fixture(root);
    const cleanInstaller = vi.fn(async () => ({ exitCode: 1, timedOut: false, stdout: '', stderr: '', durationMs: 0 }));
    const verifyProposedTree = vi.fn(async () => ({ head: input.stageBinding.sha, tree: 'forged', classification: 'CLEAN_UPGRADE', probeSha256: null }));
    const direct = { ...input, cleanInstaller, verifyProposedTree };
    expect(await runPrLifecycleWorkflow(direct)).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(cleanInstaller).toHaveBeenCalledOnce();
    expect(verifyProposedTree).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(github.calls.create).toBe(0);
  });

  it('blocks a tampered archived probe before installation or push', async () => {
    const { input, push, github } = await fixture(root, true);
    const archive = join(dirname(getOmegaCheckpointFile(input.runtime)!), 'locked-probes');
    await mkdir(archive, { recursive: true });
    await writeFile(join(archive, input.probeManifest!.probeSha256), 'tampered behavior');
    const install = vi.fn(input.cleanInstaller!);
    expect(await runPrLifecycleWorkflow({ ...input, cleanInstaller: install })).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(install).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(github.calls.create).toBe(0);
  });

  it('blocks a resumed pushed branch with missing clean verification evidence', async () => {
    const { input, github, push } = await fixture(root);
    const live = input.runtime.app.getWorkflowState.bind(input.runtime.app);
    const lookup = vi.spyOn(input.runtime.app, 'getWorkflowState');
    try {
      expect(await runPrLifecycleWorkflow(input)).toMatchObject({ status: 'PROMOTED_READY' });
      lookup.mockImplementation((thread, ...args) => thread.endsWith('-CLEAN_VERIFIED-0') ? Promise.resolve(undefined) : live(thread, ...args));
      expect(await runPrLifecycleWorkflow(input)).toMatchObject({ status: 'RECOVERY_REQUIRED' });
      expect(push).toHaveBeenCalledTimes(1);
      expect(github.calls).toEqual({ create: 1, promote: 1, rollback: 0 });
    } finally { lookup.mockRestore(); }
  });

  it('promotes only the exact analyzed and reviewed draft, with bounded redacted metadata', async () => {
    const { input, github, initial, push, omegaRunner } = await fixture(root);
    const result = await runPrLifecycleWorkflow(input);
    expect(result).toMatchObject({ status: 'PROMOTED_READY', headSha: initial, pullRequest: { draft: false }, attemptsUsed: 0,
      sonarSnapshot: { status: 'OK', analyzedHeadSha: initial, matchesExpectedHead: true, newIssuesCount: 1 } });
    expect(push).toHaveBeenCalledTimes(1);
    expect(github.calls).toEqual({ create: 1, promote: 1, rollback: 0 });
    expect(omegaRunner).toHaveBeenCalledTimes(1);
    const records = JSON.stringify(await input.runtime.checkpointer.store.list('succeeded'));
    for (const phase of ['BRANCH_PUSHED', 'DRAFT_PR_OPENED', 'SONAR_VERIFIED', 'REVIEW_COMPLETED', 'PR_PROMOTED']) expect(records).toContain(phase);
    for (const text of [records, ...github.bodies, JSON.stringify(omegaRunner.mock.calls)]) {
      expect(text).not.toContain(githubToken);
      expect(text).not.toContain(sonarToken);
    }
  });

  it('requires recovery when the initial push has an unknown outcome', async () => {
    const { input, github, push } = await fixture(root);
    const result = await runPrLifecycleWorkflow({ ...input, gitOps: { ...input.gitOps!, push: async (cwd, branch, sha) => {
      await push(cwd, branch, sha);
      throw new Error('Connection lost after push');
    } } });
    expect(result.status).toBe('RECOVERY_REQUIRED');
    expect(github.calls).toEqual({ create: 0, promote: 0, rollback: 0 });
  });

  it('reconciles an applied Draft creation after a lost response without creating twice', async () => {
    const { input, github, push } = await fixture(root);
    let failLookup = false;
    const create = vi.fn<typeof input.githubClient.createDraftPullRequest>(async options => {
      await github.client.createDraftPullRequest(options);
      failLookup = true;
      throw new Error(githubToken);
    });
    const client = { ...github.client, createDraftPullRequest: create,
      findOpenPullRequestByHead: async (options: Parameters<typeof github.client.findOpenPullRequestByHead>[0]) => {
        if (failLookup) { failLookup = false; throw new Error(githubToken); }
        return github.client.findOpenPullRequestByHead(options);
      } };
    expect(await runPrLifecycleWorkflow({ ...input, githubClient: client })).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(github.calls).toEqual({ create: 1, promote: 0, rollback: 0 });
    expect(await runPrLifecycleWorkflow({ ...input, githubClient: client })).toMatchObject({ status: 'PROMOTED_READY', pullRequest: { number: 7 } });
    expect(github.calls).toEqual({ create: 1, promote: 1, rollback: 0 });
    expect(create).toHaveBeenCalledOnce();
    expect(push).toHaveBeenCalledOnce();
  });

  it('isolates exhausted safe reads after Draft creation without replaying or promoting', async () => {
    const { input, github, sonar, push, omegaRunner } = await fixture(root);
    const analysis = vi.fn(async () => { throw new TransientRemoteRead('offline Sonar unavailable', 0); });
    const result = await runPrLifecycleWorkflow({ ...input, sonarClient: { ...sonar.client, getPullRequestAnalysis: analysis } });
    expect(result).toMatchObject({ status: 'KEPT_DRAFT_REMOTE_READ_FAILED', pullRequest: { draft: true, number: 7 } });
    expect(analysis).toHaveBeenCalledTimes(2);
    expect(github.calls).toEqual({ create: 1, promote: 0, rollback: 0 });
    expect(push).toHaveBeenCalledOnce();
    expect(omegaRunner).not.toHaveBeenCalled();
  });

  it('keeps an unconfirmed PR body mutation in recovery', async () => {
    const { input, github } = await fixture(root);
    const githubClient = { ...input.githubClient, updatePullRequestBody: async () => { throw new Error(githubToken); } };
    const result = await runPrLifecycleWorkflow({ ...input, githubClient });
    expect(result).toMatchObject({ status: 'RECOVERY_REQUIRED', pullRequest: { draft: true, number: 7 } });
    expect(JSON.stringify(result)).not.toContain(githubToken);
    expect(github.calls).toEqual({ create: 1, promote: 0, rollback: 0 });
  });

  it('reuses a checkpointed draft without pushing or creating again, but reruns Sonar and review', async () => {
    const { input, github, head, branch, push, omegaRunner } = await fixture(root);
    const stale = sonarMock(async () => oldHead);
    expect(await runPrLifecycleWorkflow({ ...input, sonarClient: stale.client })).toMatchObject({ status: 'KEPT_DRAFT_SONAR_TIMEOUT' });
    expect(omegaRunner).not.toHaveBeenCalled();
    const exited = await runCommand(process.execPath, ['-p', 'process.pid'], { cwd: root });
    expect(exited.exitCode).toBe(0);
    const key = sha256(JSON.stringify(['fixture/widget-app', branch]));
    for (const lease of [`nightshift-pr-${key}-lifecycle.lease`, 'nightshift-pr-capacity.lease']) {
      const directory = join(root, 'state', 'checkpoints', lease);
      await mkdir(directory);
      await writeFile(join(directory, `owner-${exited.stdout.trim()}-00000000-0000-0000-0000-000000000001`), '');
    }
    const fresh = sonarMock(head);
    expect(await runPrLifecycleWorkflow({ ...input, sonarClient: fresh.client, polling: clock(15_000, 2500) })).toMatchObject({ status: 'PROMOTED_READY' });
    expect(push).toHaveBeenCalledTimes(1);
    expect(github.calls.create).toBe(1);
  });

  it('excludes a competing checkout writer across checkpoint directories', async () => {
    const runtimeAt = (name: string) => createOmegaRuntime({ omegaStateDir: join(root, name), nightshiftLlmApiKey: undefined,
      nightshiftLlmBaseUrl: undefined, nightshiftLlmModel: undefined });
    const first = await lifecycleJournal(await runtimeAt('first-state'), [], 'first', 'handoff');
    const second = await lifecycleJournal(await runtimeAt('second-state'), [], 'second', 'handoff');
    const checkout = join(root, 'checkout');
    await mkdir(checkout);
    const competing = vi.fn(async () => {});
    await first.lockCheckout(checkout, async () => {
      await expect(second.lockCheckout(checkout, competing)).rejects.toThrow('lease is already held');
      expect(competing).not.toHaveBeenCalled();
    });
    await second.lockCheckout(checkout, competing);
    expect(competing).toHaveBeenCalledOnce();
  });

  it('excludes a second capacity owner while the first owner is live', async () => {
    const runtime = await createOmegaRuntime({ omegaStateDir: join(root, 'state'), nightshiftLlmApiKey: undefined,
      nightshiftLlmBaseUrl: undefined, nightshiftLlmModel: undefined });
    const first = await lifecycleJournal(runtime, [], 'first', 'handoff');
    const second = await lifecycleJournal(runtime, [], 'second', 'handoff');
    let release!: () => void;
    let entered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const active = new Promise<void>((resolve) => { entered = resolve; });
    const held = first.lock('capacity', async () => { entered(); await hold; });
    await active;
    const competing = vi.fn(async () => {});
    try {
      await expect(second.lock('capacity', competing)).rejects.toThrow('lease is already held');
      expect(competing).not.toHaveBeenCalled();
    } finally { release(); await held; }
    await second.lock('capacity', competing);
    expect(competing).toHaveBeenCalledOnce();
  });

  it.each([true, false])('reconciles an interrupted promotion without replay (applied: %s)', async applied => {
    const { input, github, omegaRunner, push } = await fixture(root);
    const mark = vi.fn<typeof github.client.markPullRequestReadyForReview>(async options => {
      if (applied) await github.client.markPullRequestReadyForReview(options);
      throw new Error('Fixture lost the promotion response');
    });
    const options = { ...input, githubClient: { ...github.client, markPullRequestReadyForReview: mark } };
    expect(await runPrLifecycleWorkflow(options)).toMatchObject({ status: 'PROMOTION_STATE_UNCERTAIN' });
    const resumed = await runPrLifecycleWorkflow(options);
    expect(resumed.status).toBe(applied ? 'PROMOTED_READY' : 'PROMOTION_STATE_UNCERTAIN');
    if (applied) expect(resumed).toMatchObject({ reviewResult: { decision: 'APPROVE' }, sonarSnapshot: { status: 'OK' } });
    expect(github.calls).toEqual({ create: 1, promote: applied ? 1 : 0, rollback: 0 });
    expect(mark).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect(omegaRunner).toHaveBeenCalledTimes(1);
  });

  it('rolls a raced promotion back to Draft', async () => {
    const { input, head, branch } = await fixture(root);
    const github = githubMock(head, branch, { drift: true });
    expect(await runPrLifecycleWorkflow({ ...input, githubClient: github.client })).toMatchObject({ status: 'KEPT_DRAFT_HEAD_DRIFT', pullRequest: { draft: true } });
    expect(github.calls).toEqual({ create: 1, promote: 1, rollback: 1 });
  });

  it('leaves rejection in Draft and never calls promotion', async () => {
    const { input, github, omegaRunner } = await fixture(root);
    omegaRunner.mockResolvedValue({ content: JSON.stringify({ ...approved, decision: 'REJECT' }) });
    expect(await runPrLifecycleWorkflow(input)).toMatchObject({ status: 'KEPT_DRAFT_REVIEW_REJECTED' });
    expect(github.bodies.at(-1)).toContain('Independent review: REJECT');
    expect(github.calls.promote).toBe(0);
  });

  it.each(['fix', 'recover-push', 'recover-commit', 'cheat', 'exhaust'] as const)('handles a Sonar repair attempt: %s', async (mode) => {
    const { input, initial, head, github, push, omegaRunner } = await fixture(root);
    const sonar = sonarMock(head, (sha) => sha === initial);
    const fixes = mode === 'fix' || mode === 'recover-push' || mode === 'recover-commit';
    if (fixes) omegaRunner.mockImplementation(approvalRunner('REPAIRED_UPGRADE'));
    const run = vi.fn<NonNullable<PrLifecycleInput['tirionExecutor']>>(async (_command, _args, options) => {
      expect(options.stdin).toContain('new_coverage');
      expect(options.stdin).toContain(`"analysisHead":"${initial}"`);
      expect(options.stdin).toContain('candidate-attributable');
      expect(options.stdin).not.toContain(sonarToken);
      if (fixes) await writeFile(join(input.worktreePath, 'app.mjs'), '// locally verified repair\nexport const answer = 42;\n');
      if (mode === 'cheat') await writeFile(join(input.worktreePath, '.env'), 'PROTECTED=true\n');
      return { stdout: '', stderr: '', durationMs: 1, timedOut: false, exitCode: 0 };
    });
    const cleanInstaller = vi.fn(input.cleanInstaller!);
    const options = { ...input, sonarClient: sonar.client, tirionExecutor: run, cleanInstaller };
    if (mode === 'recover-push') {
      const interrupted = await runPrLifecycleWorkflow({ ...options, gitOps: { ...input.gitOps!, push: async (cwd, branch, sha) => {
        await push(cwd, branch, sha);
        if (sha !== initial) throw new Error(githubToken);
      } } });
      expect(interrupted.status).toBe('RECOVERY_REQUIRED');
      expect(JSON.stringify(interrupted)).not.toContain(githubToken);
    }
    if (mode === 'recover-commit') {
      const interrupted = await runPrLifecycleWorkflow({ ...options, gitOps: { ...input.gitOps!, commit: async path => {
        await input.gitOps!.commit(path);
        throw new Error(githubToken);
      } } });
      expect(interrupted.status).toBe('RECOVERY_REQUIRED');
      expect(push).toHaveBeenCalledOnce();
      expect(JSON.stringify(interrupted)).not.toContain(githubToken);
    }
    const result = await runPrLifecycleWorkflow(options);
    expect(result.status).toBe(fixes ? 'PROMOTED_READY' : mode === 'cheat' ? 'CHEAT_ABORT' : 'KEPT_DRAFT_SONAR_FAILED');
    expect(result.attemptsUsed).toBe(1);
    expect(github.calls.promote).toBe(fixes ? 1 : 0);
    expect(push).toHaveBeenCalledTimes(fixes ? 2 : 1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(cleanInstaller).toHaveBeenCalledTimes(fixes ? 2 : 1);
    if (fixes) expect(result.headSha).not.toBe(initial);
  });

  it('preserves a clean Draft checkout when a previous Sonar repair has no confirmed outcome', async () => {
    const { input, head, github } = await fixture(root);
    const sonar = sonarMock(head, () => true);
    const executor = vi.fn(async () => { throw new ProcessTerminationUnconfirmed(); });
    expect(await runPrLifecycleWorkflow({ ...input, sonarClient: sonar.client, tirionExecutor: executor }))
      .toMatchObject({ status: 'RECOVERY_REQUIRED' });
    const lease = await checkoutMutationLeasePath(input.worktreePath);
    expect((await stat(join(lease, 'writer-unconfirmed'))).isFile()).toBe(true);
    const nextGate = vi.fn(async () => null);
    expect(await runPrLifecycleWorkflow({ ...input, tirionExecutor: executor,
      sonarClient: { ...sonar.client, getPullRequestAnalysis: nextGate } })).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(nextGate).not.toHaveBeenCalled();
    expect(executor).toHaveBeenCalledOnce();
    expect(github.calls).toEqual({ create: 1, promote: 0, rollback: 0 });
  });

  it('enforces WIP and refuses non-HTTPS host Git remotes', async () => {
    const { input, branch, head } = await fixture(root);
    await expect(defaultLifecycleGit.remoteHead(input.worktreePath, branch, target)).rejects.toThrow('Unapproved GitHub origin');
    const github = githubMock(head, branch, { occupied: true });
    expect(await runPrLifecycleWorkflow({ ...input, githubClient: github.client })).toMatchObject({ status: 'WIP_LIMIT' });
    expect(github.calls.create).toBe(0);
  });
});

import { TransientRemoteRead } from '../src/integrations/remote-read.js';

describe('offline PR client boundaries', () => {
  it('retries a transient GitHub read but does not retry authorization or writes', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const body = () => new Response('[]', { status: 200 });
    const client = createGitHubPrClient({ token: githubToken, fetchImpl });
    for (const transient of [() => Promise.reject(new TypeError('offline connection reset', { cause: { code: 'ECONNRESET' } })),
      async () => new Response(null, { status: 503 }), async () => new Response(null, { status: 429, headers: { 'Retry-After': '0' } })]) {
      fetchImpl.mockReset().mockImplementationOnce(transient).mockImplementationOnce(async () => body());
      expect(await client.listOpenNightShiftPullRequests(target)).toEqual([]);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    }
    fetchImpl.mockReset().mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(client.listOpenNightShiftPullRequests(target)).rejects.toThrow('GitHub PR request failed');
    expect(fetchImpl).toHaveBeenCalledOnce();
    fetchImpl.mockReset().mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(client.markPullRequestReadyForReview({ nodeId: 'fixture' })).rejects.toThrow('GitHub PR request failed');
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
  it.each([
    [undefined, undefined, 600_000], ['10000', undefined, 10_000], ['1800000', undefined, 1_800_000], ['invalid', 1, 1],
  ] as const)('honors environment %s and explicit deadline %s', async (env, explicit, expected) => {
    vi.stubEnv('SONAR_POLL_TIMEOUT_MS', env);
    let elapsed = 0;
    try {
      const result = await pollSonarPullRequestGate({ client: sonarMock(async () => oldHead).client,
        projectKey, pullRequest: '7', expectedHeadSha: newHead, ...(explicit === undefined ? {} : { timeoutMs: explicit }),
        now: () => elapsed, sleep: async ms => { elapsed += ms; }, pollIntervalMs: 60_000 });
      expect(elapsed).toBe(expected);
      expect(result).toMatchObject({ status: 'TIMEOUT', matchesExpectedHead: false, analyzedHeadSha: oldHead });
    } finally { vi.unstubAllEnvs(); }
  });

  it.each(['', '9999', '1800001', '1e5', '10000\n', '+10000'])('rejects invalid environment deadline %j before polling', async value => {
    vi.stubEnv('SONAR_POLL_TIMEOUT_MS', value);
    const analysis = vi.fn(async () => oldHead);
    try {
      await expect(pollSonarPullRequestGate({ client: sonarMock(analysis).client, projectKey, pullRequest: '7',
        expectedHeadSha: newHead })).rejects.toThrow('Invalid SONAR_POLL_TIMEOUT_MS');
      expect(analysis).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it('ignores stale analysis, parses actual gate conditions, and times out on a stale head', async () => {
    let times = 0;
    const { client } = sonarMock(async () => ++times === 1 ? oldHead : newHead, () => true);
    const input = { client, projectKey, pullRequest: '7', expectedHeadSha: newHead, ...clock() };
    expect(await pollSonarPullRequestGate(input)).toMatchObject({ status: 'ERROR', analyzedHeadSha: newHead, conditions: [condition] });
    expect(await pollSonarPullRequestGate({ ...input, ...clock(), client: sonarMock(async () => oldHead).client })).toMatchObject({ status: 'TIMEOUT', matchesExpectedHead: false });
  });

  it('distinguishes missing PR analysis from a malformed response', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ pullRequests: [] })).mockResolvedValueOnce(response({ pullRequests: sonarToken }));
    const client = createSonarQubeClient({ token: sonarToken, fetchImpl });
    await expect(client.getPullRequestAnalysis({ projectKey, pullRequest: '7' })).resolves.toBeNull();
    await expect(client.getPullRequestAnalysis({ projectKey, pullRequest: '7' })).rejects.toThrow(/^SonarQube returned a malformed response$/);
  });

  it('reads nested Sonar commit.sha and keeps polling while PR analysis is pending', async () => {
    const listPayloads = [
      { pullRequests: [{ key: '7', branch: 'upgrade' }] },
      { pullRequests: [{ key: '7', branch: 'upgrade', commit: { sha: newHead } }] },
      { pullRequests: [{ key: '7', branch: 'upgrade', commit: { sha: newHead }, analysisDate: date, status: { qualityGateStatus: 'NONE' } }] },
      { pullRequests: [{ key: '7', branch: 'upgrade', commit: { sha: newHead }, analysisDate: date, status: { qualityGateStatus: 'OK' } }] },
      { pullRequests: [{ key: '7', branch: 'upgrade', commit: { sha: newHead }, analysisDate: date, status: { qualityGateStatus: 'OK' } }] },
    ];
    let listCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      const address = new URL(String(url));
      if (address.pathname === '/api/project_pull_requests/list') {
        return response(listPayloads[Math.min(listCalls++, listPayloads.length - 1)]);
      }
      if (address.pathname === '/api/qualitygates/project_status') {
        return response({ projectStatus: { status: 'OK', conditions: [{ status: 'OK', metricKey: 'new_violations', actualValue: '0' }] } });
      }
      if (address.pathname === '/api/issues/search') {
        return response({ paging: { total: 0 }, issues: [] });
      }
      throw new Error('Unexpected Sonar route');
    });
    const client = createSonarQubeClient({ token: sonarToken, fetchImpl });
    const timer = clock(50, 5);
    const snapshot = await pollSonarPullRequestGate({ client, projectKey, pullRequest: '7', expectedHeadSha: newHead, ...timer });
    expect(snapshot).toMatchObject({ status: 'OK', analyzedHeadSha: newHead, matchesExpectedHead: true, newIssuesCount: 0 });
    expect(listCalls).toBe(5);
    expect(timer.now()).toBe(15);

    const malformedFetch = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response({ pullRequests: [{ key: '7', branch: 'upgrade', commit: { sha: 'invalid' }, analysisDate: date, status: { qualityGateStatus: 'OK' } }] }))
      .mockResolvedValueOnce(response({ pullRequests: [{ key: '7', branch: 'upgrade', commit: { sha: oldHead }, commitSha: newHead, analysisDate: date, status: { qualityGateStatus: 'OK' } }] }));
    const malformedClient = createSonarQubeClient({ token: sonarToken, fetchImpl: malformedFetch });
    await expect(malformedClient.getPullRequestAnalysis({ projectKey, pullRequest: '7' })).rejects.toThrow(/^SonarQube returned a malformed response$/);
    await expect(malformedClient.getPullRequestAnalysis({ projectKey, pullRequest: '7' })).rejects.toThrow(/^SonarQube returned a malformed response$/);
  });

  it('blocks unsafe request inputs and refuses unconfirmed Ready state', async () => {
    const { client, fetchImpl } = githubMock(async () => newHead, `${BRANCH_PREFIX}fixture`, { incomplete: true });
    await expect(client.listOpenNightShiftPullRequests({ ...target, owner: '../other' })).rejects.toThrow('Invalid GitHub PR data');
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(client.markPullRequestReadyForReview({ nodeId: 'PR_7' })).rejects.toThrow('Invalid GitHub PR data');
    const redirect = createGitHubPrClient({ token: githubToken, fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(Response.redirect('https://example.invalid', 302)) });
    await expect(redirect.listOpenNightShiftPullRequests(target)).rejects.toThrow(/^GitHub PR request failed$/);
  });
});
