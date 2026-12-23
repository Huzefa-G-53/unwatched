import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import * as stageRunner from '../src/engine/stage-runner.js';
import { checkoutFingerprint, engineerGit } from '../src/agents/engineer-audit.js';
import { decodeAnalystFailure } from '../src/contracts/analyst-diagnostics.js';
import { sha256 } from '../src/agents/analyst-safety.js';
import { parseTargetRepoConfig, parseUpgradeCandidate, WIP_CAP } from '../src/contracts/schemas.js';
import { acquirePinnedWorktree } from '../src/engine/worktree-manager.js';
import { upgradeReceipts } from '../src/workflows/upgrade-receipts.js';
import type { TirionExecutor } from '../src/agents/tirion-runner.js';
import { runCommand } from '../src/engine/process-runner.js';
import { BRANCH_PREFIX, upgradeKey } from '../src/engine/upgrade-identity.js';
import { createGitHubPrClient } from '../src/integrations/github-pr.js';
import { createOmegaRuntime } from '../src/integrations/omega-runtime.js';
import type { OmegaPromptRunner } from '../src/integrations/omega-runtime.js';
import { AtomicOmegaToolJournal } from '../src/integrations/omega-tool-journal.js';
import { readRemoteHead } from '../src/workflows/pr-lifecycle-git.js';
import { checkUpgradeMemory, recordUpgradeMemory } from '../src/workflows/upgrade-memory.js';
import { runUpgradePipeline, toUpgradeReportEntry } from '../src/workflows/upgrade-pipeline.js';
import type { UpgradePipelineInput } from '../src/workflows/upgrade-pipeline.js';

import { generateShiftReport, readOvernightManifest } from '../src/workflows/shift-report.js';
import { shiftStateStore } from '../src/workflows/shift-state.js';
import { runShiftPass } from '../src/workflows/shift-coordinator.js';
import { runOvernightShift } from '../src/workflows/overnight-shift.js';
import { reviewerCitation } from './fixtures/reviewer-evidence.js';
import { mochaSpecOutput } from './fixtures/mocha-suite-output.js';

const secrets = ['fixture-github-private-value', 'fixture-sonar-private-value', 'fixture-omega-private-value'] as const;
const markers = ['RAW-DIFF-MARKER', 'RAW-PROMPT-MARKER', 'RAW-TRANSCRIPT-MARKER'];
const approved = { decision: 'APPROVE', verdict: { classification: 'NOISE_FALSE_POSITIVE', confidence: 0.95,
  evidence: [secrets[1]], repairGuidance: null, deferReason: null }, findings: [] };
const candidate = { repoId: 'fixture', packageName: 'widget', currentVersion: '1.0.0', targetVersion: '2.0.0', semverDiff: 'major' as const,
  idempotencyKey: upgradeKey('fixture', 'widget', '2.0.0'), advisoryCount: 0, priorityScore: 1 };
const baseCandidate = candidate;
const branch = `${BRANCH_PREFIX}${candidate.idempotencyKey.slice(4)}`;
const date = '2026-01-02T00:00:00.000Z';
const ok = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
const delay = { timeoutMs: 15_000, pollIntervalMs: 5000 };

function runtimeAt(root: string) {
  return createOmegaRuntime({ omegaStateDir: join(root, 'state'), nightshiftLlmBaseUrl: 'https://offline.invalid/v1', nightshiftLlmModel: 'offline', nightshiftLlmApiKey: secrets[2] });
}

function githubFixture(head: () => Promise<string>) {
  let body: string | undefined;
  let draft = true;
  let occupied = false;
  const counts = { create: 0, promote: 0 };
  const fullName = 'fixture/widget-app';
  const fetchImpl = vi.fn<typeof fetch>(async (url, request) => {
    const address = new URL(String(url));
    expect(address.origin).toBe('https://api.github.com');
    const payload = JSON.parse(typeof request?.body === 'string' ? request.body : '{}') as { body?: string; query?: string; draft?: boolean };
    const sha = await head();
    if (address.pathname === '/graphql') {
      expect(payload.query).toContain('markPullRequestReadyForReview');
      counts.promote++;
      draft = false;
      return Response.json({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, headRefOid: sha } } } });
    }
    if (request?.method === 'POST') { expect(payload.draft).toBe(true); counts.create++; body = payload.body; }
    if (request?.method === 'PATCH') body = payload.body;
    const pr = { number: 7, node_id: 'PR_7', html_url: `https://github.com/${fullName}/pull/7`, state: 'open', draft, body,
      head: { ref: branch, sha, repo: { full_name: fullName } }, base: { ref: 'main', repo: { full_name: fullName } } };
    if (address.pathname.endsWith('/7') || request?.method === 'POST') return Response.json(pr);
    if (occupied && !address.searchParams.has('head')) return Response.json([{
      ...pr, number: 9, node_id: 'PR_9', body: '', head: { ...pr.head, ref: `${BRANCH_PREFIX}unrelated` },
    }]);
    return Response.json(body ? [pr] : []);
  });
  return { client: createGitHubPrClient({ token: secrets[0], fetchImpl }), counts, fetchImpl, occupy: (value: boolean) => { occupied = value; } };
}

type Mode = 'clean' | 'repair' | 'repair-fail' | 'cheat' | 'defer' | 'install-fail' | 'baseline-fail';
async function writeFixtureLock(cwd: string, version: string) {
  await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { widget: version } }, 'node_modules/widget': { version },
  } }));
}

async function fixture(root: string, mode: Mode = 'clean', options: {
  probe?: boolean; silentRegression?: boolean; gate?: 'ERROR' | 'STALE'; suiteOutput?: 'timing' | 'application' | 'mocha'; repoId?: string; emptyGitTemplate?: boolean;
} = {}) {
  const repoId = options.repoId ?? 'fixture';
  const candidate = parseUpgradeCandidate({ ...baseCandidate, repoId, idempotencyKey: upgradeKey(repoId, 'widget', '2.0.0') }, 'offline candidate');
  const source = join(root, 'source');
  const bare = join(root, 'remote.git');
  const repo = { id: repoId, name: 'Fixture', localPath: source, repoUrl: 'https://github.com/fixture/widget-app', baseBranch: 'main',
    testCommand: `"${process.execPath}" ${options.suiteOutput ? '' : '--test '}suite.mjs`, sonarProjectKey: 'fixture-app', maxOpenPrs: 3 };
  await mkdir(source, { recursive: true });
  await engineerGit(source, 'init', '-b', 'main', ...(options.emptyGitTemplate ? ['--template='] : []));
  await engineerGit(source, 'init', '--bare', bare);
  await engineerGit(source, 'remote', 'add', 'origin', bare);
  await engineerGit(source, 'config', 'user.name', 'Fixture');
  await engineerGit(source, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(source, '.gitignore'), 'node_modules/\n');
  await writeFile(join(source, 'package.json'), JSON.stringify({ dependencies: { widget: '1.0.0' }, scripts: { test: 'node --test suite.mjs' } }));
  const behavior = `export const widgetLabel = name => name.trim() + ':' + (value === 'regressed' ? 'unavailable' : 'ready');\n`;
  const dependencyUse = `export async function loadWidget() {
  const dependency = await import('widget');
  return dependency.default();
}\n`;
  if (options.silentRegression) await writeFile(join(source, 'app.mjs'), `import { readFileSync } from 'node:fs';
export const value = JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).dependencies.widget === '2.0.0' ? 'regressed' : 'fixed';
${dependencyUse}${behavior}`);
  else await writeFile(join(source, 'app.mjs'), `export const value = '${mode === 'clean' ? 'fixed' : 'original'}';\n${dependencyUse}${behavior}`);
  const scriptedTap = `import { readFileSync } from 'node:fs';
const upgrade = JSON.parse(readFileSync('package.json')).dependencies.widget === '2.0.0';
console.log('TAP version 13\\n# total: ' + (${options.suiteOutput === 'application'} && upgrade ? 43 : 42)
  + '\\nok 1 - fixture\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms ' + (upgrade ? 2 : 1));`;
  const scriptedMocha = `import { readFileSync } from 'node:fs';
const upgraded = JSON.parse(readFileSync('package.json')).dependencies.widget === '2.0.0';
process.stdout.write(upgraded ? ${JSON.stringify(mochaSpecOutput(81, 53))} : ${JSON.stringify(mochaSpecOutput(40, null))});
const warningPid = upgraded ? 5678 : 1234;
process.stderr.write('(node:' + warningPid + ') [DEP0060] DeprecationWarning: fixture warning\\n'
  + '(Use \u0060node --trace-deprecation ...\u0060 to show where the warning was created)\\n');`;
  await writeFile(join(source, 'suite.mjs'), options.suiteOutput === 'mocha' ? scriptedMocha
    : options.suiteOutput ? scriptedTap : `import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { value } from './app.mjs';
test('behavior', () => {
  console.log(${JSON.stringify(markers[0])});
  if (!existsSync('node_modules/baseline-ready')) throw new Error('Pinned fixture must be installed');
  const upgrade = JSON.parse(readFileSync('package.json')).dependencies.widget === '2.0.0';
  if (${mode === 'baseline-fail'} || (${!options.silentRegression} && upgrade && value !== 'fixed')) throw new Error(${JSON.stringify(secrets.join(' '))});
});`);
  await writeFixtureLock(source, '1.0.0');
  await engineerGit(source, 'add', '--all');
  await engineerGit(source, 'commit', '-m', 'baseline');
  const baseRef = (await engineerGit(source, 'rev-parse', 'HEAD')).trim();
  const head = async () => await readRemoteHead(source, branch) ?? baseRef;
  const github = githubFixture(head);
  const gitOps = { remoteHead: readRemoteHead, commit: async (cwd: string) => { await engineerGit(cwd, 'commit', '-m', 'verified fixture'); },
    push: vi.fn(async (cwd: string, ref: string, sha: string) => { await engineerGit(cwd, 'push', 'origin', `${sha}:refs/heads/${ref}`); }) };
  const gate = options.gate === 'ERROR' ? 'ERROR' : 'OK';
  const sonarClient = { getPullRequestAnalysis: vi.fn(async () => ({ pullRequestKey: '7', branch: 'upgrade', commitSha: options.gate === 'STALE' ? baseRef : await head(),
    analysisDate: date, qualityGateStatus: gate } as const)), getQualityGateDetails: vi.fn(async () => ({ status: gate as 'OK' | 'ERROR', conditions: [] })),
    getProjectIssues: vi.fn(async () => []) } satisfies NonNullable<UpgradePipelineInput['sonarClient']>;
  const plan = { idempotencyKey: candidate.idempotencyKey, affectedFiles: mode === 'repair' || options.probe ? ['app.mjs'] : [], sonarRiskNotes: [],
    breakingChanges: options.probe ? ['Preserve behavior'] : [], shouldDefer: mode === 'defer', deferReason: mode === 'defer' ? secrets[0] : null };
  const omegaRunner = vi.fn<OmegaPromptRunner>().mockResolvedValueOnce({ content: JSON.stringify(plan),
    usage: { inputTokens: 7, outputTokens: 3, totalTokens: 12 } });
  if (options.probe) omegaRunner.mockResolvedValueOnce({ content: JSON.stringify({ fileExtension: '.test.mjs', testCaseNames: ['remains stable'],
    code: "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { widgetLabel } from '../../app.mjs';\ntest('remains stable', () => assert.equal(widgetLabel(' widget '), 'widget:ready'));\n" }) });
  omegaRunner.mockImplementation(async (_agent, prompt) => ({ content: JSON.stringify(mode === 'install-fail' || mode === 'repair-fail'
    ? { rootCauseCategory: 'REPAIR_EXHAUSTED', recommendation: 'DEFER_UPGRADE', conciseReason: secrets.join(' ') }
    : { ...approved, verdict: { ...approved.verdict, evidence: [reviewerCitation(prompt, mode === 'repair' ? 'REPAIRED_UPGRADE' : 'RAW_UPGRADE', options.probe ? 'locked' : 'suite-only'),
    ...approved.verdict.evidence] } }) }));
  let checkout: string | undefined;
  const installer = vi.fn<NonNullable<UpgradePipelineInput['installer']>>(async cwd => {
    checkout = cwd;
    if (mode !== 'install-fail') await writeFixtureLock(cwd, '2.0.0');
    return mode === 'install-fail' ? { ...ok, exitCode: 17, stderr: `${markers[2]} ${secrets.join(' ')}` } : ok;
  });
  const tirionExecutor = vi.fn<TirionExecutor>(async (_command, _args, run) => {
    if (mode === 'repair') await writeFile(join(run.cwd, 'app.mjs'), `export const value = 'fixed';\n${behavior}`);
    if (mode === 'cheat') await writeFile(join(run.cwd, '.github'), 'forbidden control');
    return { ...ok, stdout: `${markers[2]} ${secrets.join(' ')}` };
  });
  let tick = Date.parse(date);
  const baselineInstaller = vi.fn<NonNullable<UpgradePipelineInput['baselineInstaller']>>(async cwd => {
    await mkdir(join(cwd, 'node_modules'), { recursive: true });
    await writeFile(join(cwd, 'node_modules', 'baseline-ready'), 'installed from pinned fixture');
    return ok;
  });
  const input: UpgradePipelineInput = { repo, candidate, baseRef, baselineInstaller, runtime: await runtimeAt(root), maxRetries: 1, runId: 'offline-1',
    worktreeRoot: join(root, 'worktrees'), githubClient: github.client, sonarClient, gitOps, omegaRunner, installer, tirionExecutor,
    now: () => tick, sleep: async ms => { tick += ms; }, polling: delay, credentialValues: secrets,
    fetchImpl: vi.fn<typeof fetch>(async () => Response.json({ versions: {}, repository: undefined, description: markers[1] })) };
  return { input, checkout: () => checkout, github, sonarClient, installer, tirionExecutor, omegaRunner, gitOps };
}

async function stateContents(path: string): Promise<string> {
  const entries = await readdir(path, { withFileTypes: true });
  return (await Promise.all(entries.map(entry => entry.isDirectory()
    ? stateContents(join(path, entry.name)) : readFile(join(path, entry.name), 'utf8')))).join('\n');
}

async function assertNoRawState(root: string, output: unknown) {
  const serialized = `${JSON.stringify(output)}\n${await stateContents(join(root, 'state'))}`;
  for (const marker of [...secrets, ...markers]) expect(serialized).not.toContain(marker);
}

function permissionDenied(stopped: boolean) {
  return { ...ok, exitCode: 1, stdout: JSON.stringify({ schema_version: 1, exit_code: 1, exit_classification: 'permission_fail',
    detail: [...secrets, ...markers].join(' ') }), ...(stopped ? { safeToReplay: true as const } : {}) };
}

async function worktrees(input: UpgradePipelineInput) {
  return (await engineerGit(input.repo.localPath, 'worktree', 'list', '--porcelain')).split('\n').filter(line => line.startsWith('worktree '));
}

describe('offline single-upgrade pipeline', { timeout: 120_000 }, () => {
  it('resumes a legacy checkpoint in its original descriptive checkout', async () => {
    const { input, github, omegaRunner } = await fixture(root, 'defer');
    const repo = parseTargetRepoConfig(input.repo, 'repo');
    const candidate = parseUpgradeCandidate(input.candidate, 'candidate');
    const source = await realpath(repo.localPath);
    const parent = input.worktreeRoot!;
    const id = JSON.stringify([input.runId, candidate.idempotencyKey]);
    // Fixture for the original persisted binding and WORKTREE_STARTED payload, not the new layout.
    const owner = sha256(JSON.stringify([id, repo, source, candidate, input.baseRef, input.maxRetries, false,
      true, parent, WIP_CAP, null, null, input.polling?.timeoutMs, input.polling?.pollIntervalMs, null]));
    const legacy = await acquirePinnedWorktree({ repo, candidate, worktreeRoot: join(parent, sha256(id)), baseRef: input.baseRef, owner });
    const receipts = await upgradeReceipts(input.runtime, [source, legacy.worktreePath], id, owner, secrets);
    await receipts.write('WORKTREE_STARTED', {});
    await receipts.write('WORKTREE_READY', { branch: legacy.branchName, fingerprint: await checkoutFingerprint(legacy.worktreePath),
      startedAt: new Date().toISOString() });
    expect(await runUpgradePipeline({ ...input, publishPr: false, keepWorktreeOnExit: true })).toMatchObject({ status: 'DEFERRED' });
    expect(input.baselineInstaller).toHaveBeenCalledExactlyOnceWith(legacy.worktreePath);
    expect(omegaRunner).toHaveBeenCalledOnce();
    expect(github.fetchImpl).not.toHaveBeenCalled();
    expect(await readdir(parent)).toEqual([sha256(id)]);
  });

  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'nightshift stage 4b '));
    vi.stubEnv('GITHUB_TOKEN', secrets[0]);
    vi.stubEnv('SONAR_TOKEN', secrets[1]);
    vi.stubEnv('NIGHTSHIFT_LLM_API_KEY', secrets[2]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  });

  it.each([['clean', 0], ['repair', 1]] as const)('promotes a %s upgrade only on its exact analyzed head', async (mode, attemptsUsed) => {
    const { input, github, omegaRunner, installer, tirionExecutor, gitOps } = await fixture(root, mode, { probe: true });
    let elapsed = 0;
    const result = await runUpgradePipeline({ ...input, now: () => Date.parse(date) + elapsed,
      afterPhase: phase => { if (phase === 'ANALYST_COMPLETED') elapsed = 250; } });
    const verificationBoundaries = (await stateContents(join(root, 'state'))).match(/"boundary":"(?:MATERIALIZE|INSTALL|VERIFY|PROBE|UNKNOWN)"/g);
    expect(result, `Clean verification boundaries: ${verificationBoundaries?.join(', ') ?? 'none'}`).toMatchObject({ status: 'PROMOTED_READY', attemptsUsed, probeDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      sonar: { status: 'OK', analyzedHeadSha: result.headSha, matchesExpectedHead: true }, review: { decision: 'APPROVE' } });
    expect(github.counts).toEqual({ create: 1, promote: 1 });
    expect(gitOps.push).toHaveBeenCalledOnce();
    expect(omegaRunner).toHaveBeenCalledTimes(3);
    expect(installer).toHaveBeenCalledOnce();
    expect(tirionExecutor).toHaveBeenCalledTimes(attemptsUsed);
    expect(await worktrees(input)).toHaveLength(1);
    expect(result.durationMs).toBe(250);
    expect(result.tokenUsage).toEqual({ promptTokens: 7, completionTokens: 3, totalTokens: 12 });
    const report = toUpgradeReportEntry(result);
    expect(report).toMatchObject({ durationMs: result.durationMs, tokenUsage: result.tokenUsage });
    expect(report).toMatchObject({ status: 'PROMOTED_READY', prUrl: 'https://github.com/fixture/widget-app/pull/7', attemptsUsed });
    await assertNoRawState(root, [result, report]);
  });

  it.each([
    ['timing', 'CLEAN_UPGRADE', 'RUNNER_NOISE'],
    ['mocha', 'PROMOTED_READY', 'RUNNER_NOISE'],
    ['application', 'DEFERRED_UNEXPLAINED_OUTPUT', 'UNEXPLAINED_SUITE_OUTPUT'],
  ] as const)('gates repair and publication on resolved suite output: %s', async (suiteOutput, status, category) => {
    const { input, github, tirionExecutor, gitOps } = await fixture(root, 'clean', { suiteOutput });
    const result = await runUpgradePipeline({ ...input, publishPr: suiteOutput !== 'timing' });
    expect(result).toMatchObject({ status, attemptsUsed: 0, engineeringDiagnostics: { raw: {
      category, suite: 'passed', suiteCount: suiteOutput === 'mocha' ? 2 : 1, probe: 'not-run', probeSkipReason: 'no-testable-breaking-changes',
    } } });
    expect(tirionExecutor).not.toHaveBeenCalled();
    if (suiteOutput === 'mocha') {
      expect(result).toMatchObject({ sonar: { status: 'OK', analyzedHeadSha: result.headSha, matchesExpectedHead: true },
        review: { decision: 'APPROVE', deterministicGatePassed: true } });
      expect(gitOps.push).toHaveBeenCalledOnce();
      expect(github.counts).toEqual({ create: 1, promote: 1 });
    } else if (suiteOutput === 'application') {
      expect(gitOps.push).not.toHaveBeenCalled();
      expect(github.counts).toEqual({ create: 0, promote: 0 });
    }
  });

  it('restores a permission failure and continues the shift after isolating empty metadata directories', async () => {
    const first = await fixture(root, 'repair', { emptyGitTemplate: true });
    const second = await fixture(join(root, 'next'), 'clean', { repoId: 'healthy' });
    first.tirionExecutor.mockImplementation(async (_command, _args, { cwd }) => {
      const before = await checkoutFingerprint(cwd);
      const hooks = resolve(cwd, (await engineerGit(cwd, 'rev-parse', '--git-path', 'hooks')).trim());
      await Promise.all([mkdir(join(cwd, '.agents')), mkdir(join(cwd, '.tirion')), mkdir(hooks)]);
      expect(await checkoutFingerprint(cwd)).toBe(before);
      return permissionDenied(true);
    });
    const runId = 'c8dec036-373e-401b-ae0f-a93d21080f6a';
    const runsRoot = join(root, 'runs');
    const candidate = { ...first.input.candidate, priorityScore: 100 };
    await expect(runUpgradePipeline({ ...first.input, candidate, runId: `${runId}-1`, publishPr: false,
      afterPhase: phase => { if (phase === 'ENGINEER_COMPLETED') throw new Error('interrupted after durable permission receipt'); },
    })).rejects.toThrow('worktree retained');
    first.input.runtime = await runtimeAt(root);
    const shift = await runShiftPass({ cwd: root, runsRoot, localOnly: true, maxRetries: 1, repos: [first.input.repo, second.input.repo],
      discover: async repo => [repo.id === 'fixture' ? candidate : second.input.candidate],
      pipelineOptions: async (_state, item) => item.repoKey === 'fixture' ? first.input : second.input,
    }, runId);
    expect(shift.state).toMatchObject({ status: 'COMPLETED', queue: [
      { status: 'FAILED', outcome: 'REPAIR_SETUP_ISOLATED' }, { status: 'COMPLETED', outcome: 'CLEAN_UPGRADE' },
    ] });
    expect(first.tirionExecutor).toHaveBeenCalledOnce();
    expect(second.installer).toHaveBeenCalledOnce();
    expect(first.gitOps.push).not.toHaveBeenCalled();
    expect(await worktrees(first.input)).toHaveLength(1);
    const artifacts = await generateShiftReport({ runsRoot, runId, outside: [], offlineTestEvidence: true });
    const report = JSON.parse(await readFile(artifacts.json.path, 'utf8'));
    expect(report.upgrades).toContainEqual(expect.objectContaining({ status: 'REPAIR_SETUP_ISOLATED', engineeringDiagnostics: {
      baselineCount: 1, raw: expect.objectContaining({ category: 'SUITE_FAILED', probe: 'not-run' }),
      repairs: [{ exitCode: 1, kind: 'exit', transport: 'permission-denied', transportAttempts: 1, boundary: 'repair-transport' }],
    } }));
    expect(await readFile(artifacts.html.path, 'utf8')).toContain('permission-denied');
    await assertNoRawState(root, report);
  });

  it('quarantines a confirmed-stopped permission denial with an allowed-file edit and continues the shift', async () => {
    const first = await fixture(root, 'repair');
    const second = await fixture(join(root, 'next'), 'clean', { repoId: 'healthy' });
    let mutatedWorktree = '';
    first.tirionExecutor.mockImplementation(async (_command, _args, { cwd }) => {
      mutatedWorktree = cwd;
      await writeFile(join(cwd, 'app.mjs'), '// partial edit before permission denied\n');
      return permissionDenied(true);
    });
    const runId = 'd9dec036-373e-401b-ae0f-a93d21080f6b';
    const runsRoot = join(root, 'runs');
    const candidate = { ...first.input.candidate, priorityScore: 100 };
    const shift = await runShiftPass({ cwd: root, runsRoot, localOnly: true, maxRetries: 1, repos: [first.input.repo, second.input.repo],
      discover: async repo => [repo.id === 'fixture' ? candidate : second.input.candidate],
      pipelineOptions: async (_state, item) => item.repoKey === 'fixture' ? first.input : second.input,
    }, runId);
    expect(shift.state).toMatchObject({ status: 'COMPLETED', queue: [
      { status: 'FAILED', outcome: 'REPAIR_QUARANTINED' }, { status: 'COMPLETED', outcome: 'CLEAN_UPGRADE' },
    ] });
    expect(first.tirionExecutor).toHaveBeenCalledOnce();
    expect(first.gitOps.push).not.toHaveBeenCalled();
    expect(second.installer).toHaveBeenCalledOnce();
    expect(await readFile(join(mutatedWorktree, 'app.mjs'), 'utf8')).toContain('partial edit before permission denied');
    expect(await worktrees(first.input)).toHaveLength(2);
    const artifacts = await generateShiftReport({ runsRoot, runId, outside: [], offlineTestEvidence: true });
    const report = JSON.parse(await readFile(artifacts.json.path, 'utf8'));
    expect(report.upgrades).toContainEqual(expect.objectContaining({ status: 'REPAIR_QUARANTINED' }));
  });

  it.each(['unconfirmed-writer', 'metadata-content', 'dependency-drift'] as const)('requires recovery after permission denial with %s', async kind => {
    const { input, tirionExecutor, gitOps } = await fixture(root, 'repair');
    tirionExecutor.mockImplementation(async (_command, _args, { cwd }) => {
      if (kind === 'metadata-content') {
        await mkdir(join(cwd, '.tirion'));
        await writeFile(join(cwd, '.tirion', 'settings.json'), '{}');
      }
      if (kind === 'dependency-drift') await writeFile(join(cwd, 'node_modules', 'baseline-ready'), 'changed');
      return permissionDenied(kind !== 'unconfirmed-writer');
    });
    const options = { ...input, publishPr: false };
    for (let run = 0; run < 2; run++) expect(await runUpgradePipeline(options)).toMatchObject({ status: 'RECOVERY_REQUIRED',
      engineeringDiagnostics: { repairs: [expect.objectContaining({ transport: 'permission-denied', transportAttempts: 1 })] } });
    expect(tirionExecutor).toHaveBeenCalledOnce();
    expect(gitOps.push).not.toHaveBeenCalled();
    expect(await worktrees(input)).toHaveLength(2);
  });

  it('defers and checks exact cross-run memory before acquiring a worktree', async () => {
    const { input, github, installer, omegaRunner } = await fixture(root, 'defer');
    expect(await runUpgradePipeline(input)).toMatchObject({ status: 'DEFERRED' });
    const skipped = await runUpgradePipeline({ ...input, runId: 'other' });
    expect(skipped).toMatchObject({ status: 'SKIPPED_BY_MEMORY', memory: { previousStatus: 'DEFERRED', recordedAt: date } });
    expect(toUpgradeReportEntry(skipped)).toBeUndefined();
    expect(await worktrees(input)).toHaveLength(1);
    expect(omegaRunner).toHaveBeenCalledOnce();
    expect(installer).not.toHaveBeenCalled();
    expect(github.fetchImpl).not.toHaveBeenCalled();
    await assertNoRawState(root, skipped);
  });

  it.each([['install-fail', 'INSTALL_FAIL', 0], ['repair-fail', 'REPAIR_FAILED', 1]] as const)('diagnoses %s without publication', async (mode, status, attemptsUsed) => {
    const { input, github, omegaRunner } = await fixture(root, mode);
    const result = await runUpgradePipeline(input);
    expect(result).toMatchObject({ status, attemptsUsed, diagnosis: { rootCauseCategory: 'REPAIR_EXHAUSTED', llmInvoked: true } });
    expect(omegaRunner).toHaveBeenCalledTimes(2);
    expect(github.fetchImpl).not.toHaveBeenCalled();
    expect(await worktrees(input)).toHaveLength(1);
    await assertNoRawState(root, [result, toUpgradeReportEntry(result)]);
  });

  it('fails closed on tampering and never invokes failure diagnosis', async () => {
    const { input, github, omegaRunner, tirionExecutor } = await fixture(root, 'cheat');
    expect(await runUpgradePipeline(input)).toMatchObject({ status: 'CHEAT_ABORT', attemptsUsed: 1 });
    expect(tirionExecutor).toHaveBeenCalledOnce();
    expect(omegaRunner).toHaveBeenCalledOnce();
    expect(github.fetchImpl).not.toHaveBeenCalled();
    expect(await worktrees(input)).toHaveLength(1);
  });

  it('distinguishes dependency preparation failure from a failing baseline suite', async () => {
    const { input, github, installer, omegaRunner } = await fixture(root);
    expect(await runUpgradePipeline({ ...input, baselineInstaller: async () => ({ ...ok, exitCode: 12, stderr: secrets[0] }) }))
      .toMatchObject({ status: 'BASELINE_PREPARATION_FAILED' });
    expect(installer).not.toHaveBeenCalled();
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(github.fetchImpl).not.toHaveBeenCalled();
    // A confirmed installer failure with an unchanged checkout is finalized and cleaned up.
    expect(await worktrees(input)).toHaveLength(1);
  });

  it('never engineers a failing suite-only baseline', async () => {
    const { input, github, installer } = await fixture(root, 'baseline-fail');
    const result = await runUpgradePipeline(input);
    expect(result).toMatchObject({ status: 'BASELINE_FAIL' });
    expect(toUpgradeReportEntry(result)).toMatchObject({ status: 'BASELINE_FAIL', durationMs: result.durationMs });
    expect(installer).not.toHaveBeenCalled();
    expect(github.fetchImpl).not.toHaveBeenCalled();
  });

  it('reviews locally without touching GitHub or suppressing a subsequent publishing run', async () => {
    const { input, github, sonarClient, omegaRunner } = await fixture(root);
    const local = await runUpgradePipeline({ ...input, publishPr: false });
    expect(local).toMatchObject({ status: 'CLEAN_UPGRADE', review: { decision: 'APPROVE', deterministicGatePassed: true } });
    expect(github.fetchImpl).not.toHaveBeenCalled();
    expect(sonarClient.getPullRequestAnalysis).not.toHaveBeenCalled();
    const opts = { root: join(root, 'state', 'upgrade-memory'), repoKey: candidate.repoId, ...candidate, now: input.now! };
    expect(await checkUpgradeMemory(opts)).toEqual({ shouldSkip: false });
    expect(omegaRunner).toHaveBeenCalledTimes(2);
  });

  it('retains a rejected local checkout without counting it as a report success', async () => {
    const { input, github, omegaRunner } = await fixture(root);
    omegaRunner.mockResolvedValue({ content: JSON.stringify({ ...approved, decision: 'REJECT',
      verdict: { ...approved.verdict, classification: 'SHORTCUT_DETECTED' } }) });
    const result = await runUpgradePipeline({ ...input, publishPr: false });
    expect(result).toMatchObject({ status: 'CLEAN_UPGRADE', review: { decision: 'REJECT', canPromoteToReady: false } });
    expect(toUpgradeReportEntry(result)).toBeUndefined();
    expect(await worktrees(input)).toHaveLength(2);
    expect(github.fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['ANALYST_COMPLETED', 'ENGINEER_COMPLETED', 'PIPELINE_FINALIZED'] as const)('reopens Omega and resumes after %s', async phase => {
    const { input, github, omegaRunner, installer, tirionExecutor } = await fixture(root, 'repair', { probe: true });
    await expect(runUpgradePipeline({ ...input, afterPhase: observed => { if (observed === phase) throw new Error(markers[2]); } }))
      .rejects.toThrow('worktree retained');
    expect(await worktrees(input)).toHaveLength(2);
    const resumed = await runUpgradePipeline({ ...input, runtime: await runtimeAt(root) });
    expect(resumed).toMatchObject({ status: 'PROMOTED_READY', attemptsUsed: 1 });
    expect(omegaRunner).toHaveBeenCalledTimes(3);
    expect(installer).toHaveBeenCalledOnce();
    expect(tirionExecutor).toHaveBeenCalledOnce();
    expect(github.counts).toEqual({ create: 1, promote: 1 });
    expect(await worktrees(input)).toHaveLength(1);
    expect(await runUpgradePipeline({ ...input, runtime: await runtimeAt(root) })).toEqual(resumed);
  });

  it('does not reset a persisted candidate deadline when resuming after operator shutdown', async () => {
    const { input, installer, omegaRunner } = await fixture(root);
    let now = 1_800_000_000_000;
    const signal = new AbortController();
    const common = { ...input, publishPr: false, candidateClock: () => now };
    const paused = await runUpgradePipeline({ ...common, signal: signal.signal, candidateBudgetMs: 50,
      afterPhase: async phase => { if (phase === 'WORKTREE_READY') signal.abort(); } });
    expect(paused.status).toBe('OPERATOR_SHUTDOWN');
    expect(await worktrees(input)).toHaveLength(2);
    now += 51;
    const resumed = await runUpgradePipeline({ ...common, runtime: await runtimeAt(root), candidateBudgetMs: 5000 });
    expect(resumed.status).toBe('CANDIDATE_TIMEOUT');
    expect(await worktrees(input)).toHaveLength(1);
    expect(installer).not.toHaveBeenCalled();
    expect(omegaRunner).not.toHaveBeenCalled();
  });

  it('reconciles an existing draft after interruption and requires a fresh exact-head gate', async () => {
    const { input, github, installer, omegaRunner, sonarClient } = await fixture(root);
    sonarClient.getQualityGateDetails.mockRejectedValueOnce(new Error('temporary offline Sonar failure'));
    expect(await runUpgradePipeline(input)).toMatchObject({ status: 'KEPT_DRAFT_REMOTE_READ_FAILED' });
    expect(github.counts).toEqual({ create: 1, promote: 0 });
    expect(await worktrees(input)).toHaveLength(2);
    expect(await runUpgradePipeline({ ...input, runtime: await runtimeAt(root) })).toMatchObject({ status: 'PROMOTED_READY' });
    expect(github.counts).toEqual({ create: 1, promote: 1 });
    expect(installer).toHaveBeenCalledOnce();
    expect(omegaRunner).toHaveBeenCalledTimes(2);
    expect(await worktrees(input)).toHaveLength(1);
  });

  it('does not remove a checkout that changes while waiting on Sonar', async () => {
    const { input, github, checkout, sonarClient } = await fixture(root);
    sonarClient.getQualityGateDetails.mockImplementationOnce(async () => {
      await writeFile(join(checkout()!, 'app.mjs'), 'edited after the push');
      return { status: 'OK', conditions: [] };
    });
    expect(await runUpgradePipeline(input)).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(github.counts).toEqual({ create: 1, promote: 0 });
    expect(await readFile(join(checkout()!, 'app.mjs'), 'utf8')).toBe('edited after the push');
    expect(await worktrees(input)).toHaveLength(2);
  });

  it.each(['RETRY_WITH_HINT', 'ESCALATE_HUMAN'] as const)('uses independent retry diagnosis: %s', async recommendation => {
    const { input, omegaRunner, tirionExecutor, github } = await fixture(root, 'repair', { probe: true });
    const normalRepair = tirionExecutor.getMockImplementation()!;
    tirionExecutor.mockImplementationOnce(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, durationMs: 1 }));
    omegaRunner.mockImplementation(async (_agent, prompt) => {
      const evidence = JSON.parse(prompt) as { failureCodes?: string[] };
      if (!evidence.failureCodes?.includes('VERIFIED_REPAIR_FAILED')) {
        return { content: JSON.stringify({ ...approved, decision: 'REJECT', verdict: { ...approved.verdict,
          evidence: [reviewerCitation(prompt, 'REPAIRED_UPGRADE', 'locked'), ...approved.verdict.evidence] } }) };
      }
      return { content: JSON.stringify({ rootCauseCategory: 'BREAKING_API', recommendation,
        conciseReason: 'The existing behavior still fails.', actionableHint: 'Use the replacement widget API.', }) };
    });
    tirionExecutor.mockImplementation(async (command, args, options) => {
      expect(options.stdin).toContain('Use the replacement widget API.');
      expect(options.stdin).toContain('BREAKING_API');
      return normalRepair(command, args, options);
    });
    const result = await runUpgradePipeline({ ...input, maxRetries: 2 });
    const stopped = recommendation === 'ESCALATE_HUMAN';
    expect(result).toMatchObject(stopped ? { status: 'REPAIR_FAILED', attemptsUsed: 1 } : {
      status: 'KEPT_DRAFT_REVIEW_REJECTED', attemptsUsed: 2,
      stages: { repaired: { classification: 'CLEAN_UPGRADE' } },
      review: { decision: 'REJECT', llmInvoked: true, deterministicGatePassed: true },
    });
    if (stopped) expect(result.diagnosis?.recommendation).toBe('ESCALATE_HUMAN');
    expect(tirionExecutor).toHaveBeenCalledTimes(stopped ? 1 : 2);
    expect(omegaRunner.mock.calls.filter(([, prompt]) => prompt.includes('"VERIFIED_REPAIR_FAILED"'))).toHaveLength(1);
    expect(omegaRunner).toHaveBeenCalledTimes(stopped ? 3 : 4);
    expect(omegaRunner.mock.calls.map(([agent, prompt], index) => {
      if (index < 2) return 'instructions' in agent && agent.instructions;
      return 'instructions' in agent && String(agent.instructions).includes('Schema correction') ? 'correction'
        : prompt.includes('"VERIFIED_REPAIR_FAILED"') ? 'retry diagnosis' : 'final review';
    }).slice(2)).toEqual(stopped ? ['retry diagnosis'] : ['retry diagnosis', 'final review']);
    expect(github.counts).toEqual({ create: stopped ? 0 : 1, promote: 0 });
  });

  it('blocks publication when the verified repair depends on modified node_modules', async () => {
    const { input, tirionExecutor, github, gitOps } = await fixture(root, 'repair', { probe: true });
    tirionExecutor.mockImplementation(async (_command, _args, options) => {
      await writeFile(join(options.cwd, 'node_modules', 'engineer-only'), 'not installed from lockfile');
      await writeFile(join(options.cwd, 'app.mjs'), `import { readFileSync } from 'node:fs';
readFileSync(new URL('./node_modules/engineer-only', import.meta.url));
export const value = 'fixed';`);
      return ok;
    });
    const result = await runUpgradePipeline(input);
    expect(result.stages?.repaired?.classification).toBe('CLEAN_UPGRADE');
    expect(result.status).not.toBe('PROMOTED_READY');
    expect((await stateContents(join(root, 'state'))).includes('"boundary":"VERIFY"')).toBe(true);
    expect(gitOps.push).not.toHaveBeenCalled();
    expect(github.counts).toEqual({ create: 0, promote: 0 });
  });

  it('can resume a pushed upgrade when PR capacity becomes available', async () => {
    const { input, github, installer, gitOps } = await fixture(root);
    github.occupy(true);
    const capped = { ...input, wipCap: 1 };
    expect(await runUpgradePipeline(capped)).toMatchObject({ status: 'WIP_LIMIT' });
    expect(await worktrees(input)).toHaveLength(2);
    github.occupy(false);
    expect(await runUpgradePipeline(capped)).toMatchObject({ status: 'PROMOTED_READY' });
    expect(installer).toHaveBeenCalledOnce();
    expect(gitOps.push).toHaveBeenCalledOnce();
    expect(github.counts).toEqual({ create: 1, promote: 1 });
  });

  it('reports a silent regression from persisted pipeline and shift evidence', async () => {
    const { input, github } = await fixture(root, 'repair', { probe: true, silentRegression: true });
    const runsRoot = join(root, 'runs');
    const shift = await runShiftPass({ cwd: root, repos: [input.repo], runsRoot,
      discover: async () => [input.candidate], pipelineOptions: async () => input });
    expect(shift.state.queue[0]?.outcome).toBe('PROMOTED_READY');
    expect(github.counts).toEqual({ create: 1, promote: 1 });
    const artifacts = await generateShiftReport({ runsRoot, runId: shift.runId, outside: [], offlineTestEvidence: true });
    const report = JSON.parse(await readFile(artifacts.json.path, 'utf8'));
    expect(report).toMatchObject({ metrics: { silentRegressions: 1, repaired: 1, ready: 1 }, upgrades: [{
      behavioralEvidence: { original: { suite: 'passed', probe: 'passed' }, raw: { suite: 'passed', probe: 'failed' },
        repaired: { suite: 'passed', probe: 'passed' }, probeDetectedChange: true, probeIntegrity: 'verified' },
      evidence: { cleanInstall: 'Passed on verified head' }, readyForReview: true,
    }] });
    const entry = report.upgrades[0];
    expect(entry.behavioralEvidence.cleanInstall).toMatchObject({ head: entry.headSha, probeDigest: entry.probeDigest, tree: expect.stringMatching(/^[a-f0-9]{40}$/) });
    expect(entry.sonarGate).toMatchObject({ status: 'OK', analyzedHeadSha: entry.headSha, matchesExpectedHead: true });
    const html = await readFile(artifacts.html.path, 'utf8');
    expect(html).toContain('Offline test evidence');
    expect(html).toContain('Silent regression · probe detected a change');
    await assertNoRawState(root, report);
    if (process.env.NIGHTSHIFT_WRITE_OFFLINE_REPORT === '1') {
      const path = join(process.cwd(), '.artifacts', 'report-integration');
      await mkdir(path, { recursive: true });
      await writeFile(join(path, 'morning-report.html'), html);
    }
  });

  it('Analyst resilience: isolates a probe timeout, runs the next upgrade, and keeps quarantine across passes and restart', async () => {
    const first = await fixture(root, 'clean', { probe: true });
    const second = await fixture(join(root, 'other'), 'clean', { repoId: 'second' });
    first.omegaRunner.mockReset().mockResolvedValueOnce({ content: JSON.stringify({ idempotencyKey: first.input.candidate.idempotencyKey,
      breakingChanges: ['Preserve behavior'], affectedFiles: [], sonarRiskNotes: [], shouldDefer: false, deferReason: null }) })
      .mockRejectedValue(new DOMException(markers[1], 'TimeoutError'));
    let elapsed = 0;
    let sleeps = 0;
    const shutdown = new AbortController();
    const runs = join(root, 'runs');
    const options = { cwd: root, repos: [first.input.repo, second.input.repo], localOnly: true, durationMs: 300_000,
      intervalMs: 60_000, marginMs: 0, now: () => Date.parse(date) + elapsed, monotonicNow: () => elapsed,
      discover: async (repo: typeof first.input.repo) => repo.id === first.input.repo.id
        ? [{ ...first.input.candidate, priorityScore: 10 }] : [second.input.candidate],
      pipelineOptions: async (_: unknown, item: { repoKey: string }) => item.repoKey === first.input.repo.id ? first.input : second.input,
      sleep: async (ms: number) => { elapsed += ms; if (++sleeps === 2) shutdown.abort(); } };
    const result = await runOvernightShift({ ...options, signal: shutdown.signal });
    expect(result.reason).toBe('SHUTDOWN');
    const resumed = await runOvernightShift(options, result.runId);
    expect(resumed.reason).toBe('DEADLINE');
    expect(elapsed).toBe(300_000);
    const manifest = await readOvernightManifest(result.runId, join(runs, result.runId, 'overnight.json'));
    expect(manifest.passes.length).toBeGreaterThan(2);
    const queue = await Promise.all(manifest.passes.map(async id => (await (await shiftStateStore(runs, id, [])).read())?.queue));
    expect(queue[0]).toMatchObject([
      { status: 'FAILED', outcome: 'ANALYST_FAILED', analystFailure: { operation: 'behavioral-probe', failureClass: 'MODEL_TIMEOUT',
        writerLaunched: false, reservationStarted: false, retryCount: 0, safelyIsolated: true } },
      { status: 'COMPLETED', outcome: 'CLEAN_UPGRADE' },
    ]);
    expect(queue.slice(1).flat()).toEqual([]);
    expect(first.omegaRunner).toHaveBeenCalledTimes(2);
    expect(first.installer).not.toHaveBeenCalled();
    expect(second.installer).toHaveBeenCalledOnce();
    const markdown = await readFile(resumed.artifacts.markdown.path, 'utf8');
    const log = await readFile(join(runs, 'night-shift.log'), 'utf8');
    expect(markdown).toContain('MODEL\\_TIMEOUT');
    expect(log).toContain('failureClass=MODEL_TIMEOUT');
    await assertNoRawState(root, markdown + log);
  });

  it('Analyst resilience: isolates invalid probe output and restores the terminal result without another model call', async () => {
    const { input, omegaRunner, installer } = await fixture(root, 'clean', { probe: true });
    let calls = 0;
    const runner: OmegaPromptRunner = (...args) => ++calls === 2
      ? Promise.resolve({ content: `${markers[1]} ${secrets[2]}` }) : omegaRunner(...args);
    const result = await runUpgradePipeline({ ...input, publishPr: false, omegaRunner: runner });
    expect(result).toMatchObject({ status: 'ANALYST_FAILED', analystFailure: { operation: 'behavioral-probe',
      failureClass: 'PROBE_VALIDATION_FAILED', responseReceived: true, safelyIsolated: true } });
    const restored = await runUpgradePipeline({ ...input, publishPr: false, omegaRunner: runner, runtime: await runtimeAt(root) });
    expect(restored).toEqual(result);
    expect(calls).toBe(2);
    expect(installer).not.toHaveBeenCalled();
    expect(await worktrees(input)).toHaveLength(1);
    await assertNoRawState(root, restored);
  });

  it('Analyst resilience: quarantines a failed baseline probe without suite fallback and continues the shift', async () => {
    const first = await fixture(root, 'clean', { probe: true });
    const second = await fixture(join(root, 'other'), 'clean', { repoId: 'second' });
    const failingProbe = { fileExtension: '.test.mjs', testCaseNames: ['remains stable'],
      code: "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { widgetLabel } from '../../app.mjs';\ntest('remains stable', () => assert.equal(widgetLabel(' widget '), 'wrong:value'));\n" };
    first.omegaRunner.mockReset()
      .mockResolvedValueOnce({ content: JSON.stringify({ idempotencyKey: first.input.candidate.idempotencyKey,
        breakingChanges: ['Preserve behavior'], affectedFiles: ['app.mjs'], sonarRiskNotes: [], shouldDefer: false, deferReason: null }) })
      .mockResolvedValue({ content: JSON.stringify(failingProbe) });
    const runs = join(root, 'runs');
    let elapsed = 0;
    const result = await runOvernightShift({ cwd: root, repos: [first.input.repo, second.input.repo], localOnly: true,
      durationMs: 60_000, intervalMs: 60_000, marginMs: 0,
      now: () => Date.parse(date) + elapsed, monotonicNow: () => elapsed,
      sleep: async (ms: number) => { elapsed += ms; },
      discover: async (repo: typeof first.input.repo) => repo.id === first.input.repo.id
        ? [{ ...first.input.candidate, priorityScore: 10 }] : [second.input.candidate],
      pipelineOptions: async (_: unknown, item: { repoKey: string }) => item.repoKey === first.input.repo.id ? first.input : second.input,
    });
    expect(result.reason).toBe('DEADLINE');
    const manifest = await readOvernightManifest(result.runId, join(runs, result.runId, 'overnight.json'));
    const pass = await (await shiftStateStore(runs, manifest.passes[0]!, [])).read();
    expect(pass?.queue).toMatchObject([
      { status: 'FAILED', outcome: 'ANALYST_FAILED', analystFailure: { operation: 'behavioral-probe',
        failureClass: 'PROBE_VALIDATION_FAILED', reservationStarted: true, probeExecutionStarted: true,
        writerLaunched: true, terminationVerified: true, safelyIsolated: true } },
      { status: 'COMPLETED', outcome: 'CLEAN_UPGRADE' },
    ]);
    expect(first.omegaRunner).toHaveBeenCalledTimes(3);
    expect(first.installer).not.toHaveBeenCalled();
    expect(second.installer).toHaveBeenCalledOnce();
    expect(await worktrees(first.input)).toHaveLength(1);
    expect(() => decodeAnalystFailure({ ...pass!.queue[0]!.analystFailure!, terminationVerified: false })).toThrow();
    expect(() => decodeAnalystFailure({ ...pass!.queue[0]!.analystFailure!, operation: 'impact-analysis' })).toThrow();
  });

  it('Analyst resilience: keeps recovery when the probe writer returns no termination evidence', async () => {
    const { input, installer } = await fixture(root, 'clean', { probe: true });
    const stage = vi.spyOn(stageRunner, 'runStageA').mockRejectedValueOnce(new Error(markers[2]));
    try {
      const result = await runUpgradePipeline({ ...input, publishPr: false });
      expect(result).toMatchObject({ status: 'RECOVERY_REQUIRED', analystFailure: { failureClass: 'PROBE_SETUP_FAILED',
        probeExecutionStarted: true, reservationStarted: true, writerLaunched: true, terminationVerified: false, safelyIsolated: false } });
      expect(await worktrees(input)).toHaveLength(2);
      expect(installer).not.toHaveBeenCalled();
      await assertNoRawState(root, result);
    } finally { stage.mockRestore(); }
  });

  it.each(['checkout', 'dependencies', 'reservation'] as const)('Analyst resilience: %s drift blocks isolation', async kind => {
    const { input, omegaRunner, installer } = await fixture(root, 'clean', { probe: true });
    let path = '';
    let calls = 0;
    const baselineInstaller: NonNullable<UpgradePipelineInput['baselineInstaller']> = async cwd => {
      path = cwd;
      return input.baselineInstaller!(cwd);
    };
    const runner: OmegaPromptRunner = async (...args) => {
      if (++calls === 1) return omegaRunner(...args);
      if (kind === 'checkout') await writeFile(join(path, 'app.mjs'), '// unexplained drift');
      if (kind === 'dependencies') await writeFile(join(path, 'node_modules', 'baseline-ready'), 'drift');
      if (kind === 'reservation') await writeFile(join(root, 'state', 'checkpoints', 'locked-probes', '.pending-fixture'), 'uncertain');
      return { content: markers[1]! };
    };
    const result = await runUpgradePipeline({ ...input, publishPr: false, omegaRunner: runner, baselineInstaller });
    expect(result).toMatchObject({ status: 'RECOVERY_REQUIRED', analystFailure: { safelyIsolated: false,
      failureClass: kind === 'reservation' ? 'CHECKPOINT_FAILED' : 'PROBE_VALIDATION_FAILED' } });
    expect(await worktrees(input)).toHaveLength(2);
    expect(installer).not.toHaveBeenCalled();
  });

  it('Analyst resilience: does not retry a transient reply after the persisted candidate deadline', async () => {
    const { input, omegaRunner } = await fixture(root, 'clean', { probe: true });
    let tick = Date.parse(date);
    let calls = 0;
    const runner: OmegaPromptRunner = async (...args) => {
      if (++calls === 1) return omegaRunner(...args);
      tick += 5000;
      throw Object.assign(new Error(markers[1]), { status: 503 });
    };
    const options = { ...input, publishPr: false, omegaRunner: runner, candidateBudgetMs: 5000, candidateClock: () => tick };
    const result = await runUpgradePipeline(options);
    expect(result).toMatchObject({ status: 'CANDIDATE_TIMEOUT', analystFailure: { failureClass: 'EXECUTION_CANCELLED', retryCount: 0, safelyIsolated: true } });
    expect(await runUpgradePipeline({ ...options, candidateBudgetMs: 9000 })).toEqual(result);
    expect(calls).toBe(2);
  });

  it('Analyst resilience: bounds transport retries and opens the breaker before admitting a second candidate', async () => {
    const first = await fixture(root, 'clean');
    const next = { ...first.input.candidate, packageName: 'widget-next', priorityScore: 0, idempotencyKey: upgradeKey('fixture', 'widget-next', '2.0.0') };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(markers[2], { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    let elapsed = 0;
    const { omegaRunner: _, ...pipeline } = first.input;
    try {
      const result = await runOvernightShift({ cwd: root, repos: [first.input.repo], localOnly: true, durationMs: 300_000,
        intervalMs: 60_000, marginMs: 0, monotonicNow: () => elapsed, sleep: async ms => { elapsed += ms; },
        discover: async () => [{ ...first.input.candidate, priorityScore: 10 }, next], pipelineOptions: async () => pipeline });
      expect(result.reason).toBe('CIRCUIT_BREAKER');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(first.installer).not.toHaveBeenCalled();
      const json = await readFile(result.artifacts.json.path, 'utf8');
      expect(JSON.parse(json)).toMatchObject({ runStatus: 'FAILED', candidates: [
        { status: 'FAILED', analystFailure: { failureClass: 'PROVIDER_UNAVAILABLE', attempt: 2, retryCount: 1, responseReceived: true } },
        { status: 'PENDING' },
      ] });
      await assertNoRawState(root, json);
    } finally { vi.unstubAllGlobals(); }
  });

  it('Analyst resilience: never replays a legacy failed Omega tool or checkpoint', async () => {
    const { input, omegaRunner, installer } = await fixture(root, 'clean');
    const legacy = vi.fn(async () => { throw new Error('Synthetic legacy failure'); });
    const baselineInstaller: NonNullable<UpgradePipelineInput['baselineInstaller']> = async cwd => {
      const workflow = defineWorkflow({ id: 'nightshift-migration-analyst', name: 'NightShift MigrationAnalyst', steps: [
        toolStep('impact-analysis', { name: 'nightshift_analyze', description: 'Legacy Analyst step', inputSchema: { type: 'object' }, execute: legacy }),
      ] });
      const threadId = `nightshift-analyst-${sha256(JSON.stringify([input.candidate, parseTargetRepoConfig(input.repo, 'repo'), input.baseRef, await realpath(cwd)]))}`;
      const run = await input.runtime.app.runWorkflow(workflow, { baselineCommit: input.baseRef }, { checkpointer: input.runtime.checkpointer, threadId });
      expect(run.status).toBe('failed');
      return input.baselineInstaller!(cwd);
    };
    const options = { ...input, publishPr: false, baselineInstaller };
    for (const runtime of [input.runtime, await runtimeAt(root)]) {
      expect(await runUpgradePipeline({ ...options, runtime })).toMatchObject({ status: 'RECOVERY_REQUIRED',
        analystFailure: { failureClass: 'CHECKPOINT_FAILED', safelyIsolated: false } });
    }
    expect(legacy).toHaveBeenCalledOnce();
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(installer).not.toHaveBeenCalled();
  });

  it('Analyst integration: reports a validated no-grounded-behavior skip after suite-only verification', async () => {
    const { input, omegaRunner } = await fixture(root);
    let calls = 0;
    const runner: OmegaPromptRunner = async (...args) => {
      calls++;
      if (calls === 2) return { content: JSON.stringify({ skipReason: 'no-grounded-behavior' }) };
      const reply = await omegaRunner(...args);
      return calls === 1 ? { ...reply, content: JSON.stringify({ ...JSON.parse(String(reply.content)),
        affectedFiles: ['app.mjs'], breakingChanges: ['Preserve widget readiness'] }) } : reply;
    };
    const result = await runShiftPass({ cwd: root, repos: [input.repo], localOnly: true, discover: async () => [input.candidate],
      pipelineOptions: async () => ({ ...input, omegaRunner: runner }) });
    expect(result.state.queue[0]).toMatchObject({ status: 'COMPLETED', outcome: 'CLEAN_UPGRADE' });
    expect(calls).toBe(3);
    const artifacts = await generateShiftReport({ runsRoot: join(root, 'runs'), runId: result.runId, outside: [input.repo.localPath] });
    expect(await readFile(artifacts.json.path, 'utf8')).toContain('"probeSkipReason": "no-grounded-behavior"');
    expect(await readFile(artifacts.markdown.path, 'utf8')).toContain('Analyst probe skipped: no grounded application behavior');
  });

  it('Analyst resilience: preserves the validated defer explanation in state, terminal events, and all report formats', async () => {
    const { input } = await fixture(root, 'defer');
    const summary = 'Required behavior is not covered by the pinned baseline.';
    const runner: OmegaPromptRunner = async () => ({ content: JSON.stringify({ idempotencyKey: input.candidate.idempotencyKey,
      breakingChanges: [], affectedFiles: [], sonarRiskNotes: [], shouldDefer: true, deferReason: `${summary} ${secrets[1]}` }) });
    const events = vi.fn(async () => {});
    const result = await runShiftPass({ cwd: root, repos: [input.repo], localOnly: true, discover: async () => [input.candidate],
      event: events, pipelineOptions: async () => ({ ...input, omegaRunner: runner }) });
    expect(result.state.queue[0]).toMatchObject({ status: 'COMPLETED', outcome: 'DEFERRED', analystDeferReason: expect.stringContaining(summary) });
    const artifacts = await generateShiftReport({ runsRoot: join(root, 'runs'), runId: result.runId, outside: [input.repo.localPath] });
    for (const item of [artifacts.markdown, artifacts.html, artifacts.json]) {
      const text = await readFile(item.path, 'utf8');
      expect(text).toContain(summary);
      expect(text).not.toContain(secrets[1]);
    }
    expect(events).toHaveBeenCalledWith('DEFERRED', expect.objectContaining({ reason: expect.stringContaining(summary) }));
    await assertNoRawState(root, events.mock.calls);
  });

  it('carries a capacity-limited pipeline across overnight passes without reengineering', async () => {
    const { input, github, installer, gitOps } = await fixture(root);
    github.occupy(true);
    let elapsed = 0;
    const pipelineIds: string[] = [];
    const result = await runOvernightShift({ cwd: root, repos: [input.repo], wipCap: 1,
      // The shift clock advances in the fake sleep, but the candidate also has a
      // real abort timer. K1's comparable exact-head publication took 77 seconds.
      durationMs: 360_000, intervalMs: 180_000, marginMs: 0, monotonicNow: () => elapsed,
      discover: async () => [input.candidate], pipelineOptions: async (_state, item) => {
        pipelineIds.push(item.pipelineRunId);
        return input;
      }, sleep: async ms => {
        if (!elapsed) {
          expect(await worktrees(input)).toHaveLength(2);
          expect(github.counts).toEqual({ create: 0, promote: 0 });
          github.occupy(false);
        }
        elapsed += ms;
      } });
    expect(result.reason).toBe('DEADLINE');
    expect(pipelineIds).toHaveLength(2);
    expect(new Set(pipelineIds).size).toBe(1);
    expect(installer).toHaveBeenCalledOnce();
    expect(gitOps.push).toHaveBeenCalledOnce();
    expect(github.counts).toEqual({ create: 1, promote: 1 });
  });

  it('does not push a matching tree committed on unverified intermediate history', async () => {
    const { input, github, checkout, gitOps } = await fixture(root);
    await expect(runUpgradePipeline({ ...input, afterPhase: phase => {
      if (phase === 'PUBLICATION_STARTED') throw new Error('interrupt before the first PR effect');
    } })).rejects.toThrow();
    const worktree = checkout()!;
    await engineerGit(worktree, 'commit', '--allow-empty', '-m', 'unverified intermediate commit');
    await engineerGit(worktree, 'add', 'package.json');
    await engineerGit(worktree, 'commit', '-m', 'same tested file tree');
    expect(await runUpgradePipeline(input)).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(gitOps.push).not.toHaveBeenCalled();
    expect(github.fetchImpl).not.toHaveBeenCalled();
    expect(await worktrees(input)).toHaveLength(2);
  });

  it('retains a changed checkout on resume and never opens a draft', async () => {
    const { input, github, checkout } = await fixture(root);
    await expect(runUpgradePipeline({ ...input, afterPhase: phase => { if (phase === 'ENGINEER_COMPLETED') throw new Error('interrupt'); } })).rejects.toThrow();
    await writeFile(join(checkout()!, 'app.mjs'), 'changed outside the workflow');
    expect(await runUpgradePipeline(input)).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(github.fetchImpl).not.toHaveBeenCalled();
    expect(await worktrees(input)).toHaveLength(2);
  });

  it.each([['ERROR', 'KEPT_DRAFT_SONAR_FAILED'], ['STALE', 'KEPT_DRAFT_SONAR_TIMEOUT']] as const)('uses the shared retry budget and rejects %s Sonar evidence', async (gate, status) => {
    const { input, github, tirionExecutor } = await fixture(root, 'repair', { gate });
    expect(await runUpgradePipeline(input)).toMatchObject({ status, attemptsUsed: 1 });
    expect(tirionExecutor).toHaveBeenCalledOnce();
    expect(github.counts).toEqual({ create: 1, promote: 0 });
  });

  it('rejects retry budgets outside the integer range before any effects', async () => {
    const { input, github, omegaRunner } = await fixture(root);
    for (const maxRetries of [-1, 1.25, 4, NaN]) await expect(runUpgradePipeline({ ...input, maxRetries })).rejects.toThrow('Invalid upgrade pipeline input');
    expect(github.fetchImpl).not.toHaveBeenCalled();
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(await worktrees(input)).toHaveLength(1);
    expect(await runUpgradePipeline({ ...input, maxRetries: 0, keepWorktreeOnExit: true })).toMatchObject({ status: 'PROMOTED_READY' });
    expect(await worktrees(input)).toHaveLength(2);
  });

  it('expires cooldown by exact identity without expiring promotion', async () => {
    const input = { root: join(root, 'memory'), ...candidate, repoKey: candidate.repoId, baseRef: '1'.repeat(40), recordedAt: date };
    const now = () => Date.parse(date) + 86_400_000;
    await recordUpgradeMemory({ ...input, status: 'DEFERRED' });
    expect(await checkUpgradeMemory({ ...input, now })).toEqual({ shouldSkip: false });
    expect(await checkUpgradeMemory({ ...input, now: () => now() - 1 })).toMatchObject({ shouldSkip: true });
    await recordUpgradeMemory({ ...input, status: 'PROMOTED_READY' });
    expect(await checkUpgradeMemory({ ...input, now })).toMatchObject({ shouldSkip: true, previousStatus: 'PROMOTED_READY' });
    expect(await checkUpgradeMemory({ ...input, currentVersion: '1.1.0', now })).toEqual({ shouldSkip: false });
  });

  it('rejects redirected directories, traversal, and linked state files', async () => {
    const runtime = await runtimeAt(root);
    const checkpoint = join(root, 'state', 'checkpoints');
    const external = join(root, 'external.json');
    await writeFile(external, 'outside');
    await link(external, join(checkpoint, 'runs.json.tool-journal.json'));
    await expect(runtimeAt(root)).rejects.toThrow('Could not initialize Omega runtime');
    await mkdir(join(root, 'destination'));
    await symlink(join(root, 'destination'), join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(createOmegaRuntime({ omegaStateDir: join(root, 'alias'), nightshiftLlmApiKey: undefined,
      nightshiftLlmBaseUrl: undefined, nightshiftLlmModel: undefined })).rejects.toThrow();
    expect(runtime.checkpointer.durability).toBe('sync');
    expect(await readFile(external, 'utf8')).toBe('outside');
  });

  it('persists the tool ledger across runtimes without an absent-journal warning in a fresh process', async () => {
    const script = `
import { createOmega, createWorkflowCheckpointer, defineWorkflow, InMemoryWorkflowRunStore, toolStep } from '@future-agi/omega-core';
import { createOmegaRuntime } from './src/integrations/omega-runtime.ts';
const { app, checkpointer } = process.env.WITH_JOURNAL === '1'
  ? await createOmegaRuntime({ omegaStateDir: process.env.TEST_LEDGER_ROOT })
  : { app: createOmega({ askAgents: false }), checkpointer: createWorkflowCheckpointer({ store: new InMemoryWorkflowRunStore(), durability: 'sync' }) };
const workflow = defineWorkflow({ id: 'offline-journal-probe', name: 'Offline journal probe', steps: [
  toolStep('receipt', { name: 'receipt', description: 'Return a synthetic receipt', inputSchema: { type: 'object' }, execute: async () => ({ ok: true }) }),
] });
const result = await app.runWorkflow(workflow, {}, { threadId: 'offline-probe', checkpointer });
if (result.status !== 'succeeded') process.exitCode = 1;
console.log(JSON.stringify({ status: result.status }));`;
    const args = ['--import', 'tsx', '--input-type=module'];
    const env = { ...process.env, TEST_LEDGER_ROOT: join(root, 'state') };
    const baseline = await runCommand(process.execPath, args, { cwd: process.cwd(), stdin: script, env: { ...env, WITH_JOURNAL: '0' } });
    expect(baseline).toMatchObject({ exitCode: 0, stderr: expect.stringContaining('OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT') });
    const updated = await runCommand(process.execPath, args, { cwd: process.cwd(), stdin: script, env: { ...env, WITH_JOURNAL: '1' } });
    expect(updated).toMatchObject({ exitCode: 0, stdout: baseline.stdout });
    expect(updated.stderr).not.toContain('OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT');
    const reopened = await runtimeAt(root);
    const ledger: unknown = reopened.app.runtime.journal?.store;
    if (!(ledger instanceof AtomicOmegaToolJournal)) throw new Error('Missing file-backed tool journal');
    expect(await ledger.list()).toMatchObject([{ status: 'succeeded', result: { ok: true } }]);
  });
});
