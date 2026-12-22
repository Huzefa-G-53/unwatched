import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { runCli } from '../src/cli.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';
import { acquirePinnedWorktree } from '../src/engine/worktree-manager.js';
import { createOmegaRuntime } from '../src/integrations/omega-runtime.js';
import { createShiftLogger, trackShiftLogFailures, withShutdownSignal } from '../src/runs/shift-logger.js';
import { parseShiftDuration, runOvernightShift } from '../src/workflows/overnight-shift.js';
import { recordUpgradeMemory } from '../src/workflows/upgrade-memory.js';
import * as upgradePipeline from '../src/workflows/upgrade-pipeline.js';
import { runTirionRepair } from '../src/agents/tirion-runner.js';
import { pollSonarPullRequestGate } from '../src/integrations/sonarqube-pr-poller.js';
import { readOvernightManifest } from '../src/workflows/shift-report.js';
import { shiftStateStore } from '../src/workflows/shift-state.js';

async function fixture<T>(run: (cwd: string) => Promise<T>): Promise<T> {
  const cwd = await mkdtemp(join(tmpdir(), 'nightshift-overnight-'));
  try { return await run(cwd); }
  finally { await rm(cwd, { recursive: true, force: true }); }
}

async function repository(cwd: string) {
  const localPath = join(cwd, 'target');
  await mkdir(localPath);
  await engineerGit(localPath, 'init', '-b', 'main');
  await writeFile(join(localPath, 'package.json'), '{}');
  await engineerGit(localPath, 'add', '.');
  await engineerGit(localPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'baseline');
  return { id: 'fixture', name: 'Fixture', localPath, repoUrl: 'https://github.com/fixture/app', baseBranch: 'main',
    testCommand: 'node --test', sonarProjectKey: 'fixture-app', maxOpenPrs: 3 };
}

function clock() {
  let time = Date.parse('2026-12-21T22:00:00Z');
  return { now: () => time, monotonicNow: () => time, sleep: vi.fn(async (ms: number) => { time += ms; }) };
}

it('runs multiple passes, skips a cached candidate, and writes aggregate artifacts', () => fixture(async cwd => {
  const repo = await repository(cwd);
  const time = clock();
  const runtime = await createOmegaRuntime({ omegaStateDir: join(cwd, 'omega'), nightshiftLlmApiKey: undefined,
    nightshiftLlmBaseUrl: undefined, nightshiftLlmModel: undefined });
  const candidate = { packageName: 'example-dep', repoId: repo.id, currentVersion: '1.0.0', targetVersion: '2.0.0',
    semverDiff: 'major' as const, priorityScore: 1, advisoryCount: 0, idempotencyKey: upgradeKey(repo.id, 'example-dep', '2.0.0') };
  const worktreeRoot = join(cwd, '.worktrees', 'targets');
  const baseRef = (await engineerGit(repo.localPath, 'rev-parse', 'HEAD')).trim();
  const pinned = await acquirePinnedWorktree({ repo, candidate, worktreeRoot, baseRef, owner: 'a'.repeat(64) });
  const orphanKey = upgradeKey(repo.id, 'orphan', '2.0.0');
  const orphan = join(worktreeRoot, orphanKey);
  await engineerGit(repo.localPath, 'worktree', 'add', '-b', `nightshift/dep-${orphanKey.slice(4)}`, orphan, baseRef);
  const dirtyKey = upgradeKey(repo.id, 'dirty', '2.0.0');
  const dirty = join(worktreeRoot, dirtyKey);
  await engineerGit(repo.localPath, 'worktree', 'add', '-b', `nightshift/dep-${dirtyKey.slice(4)}`, dirty, baseRef);
  await writeFile(join(dirty, 'dirty.txt'), 'preserve');
  const root = join(cwd, 'memory');
  await recordUpgradeMemory({ ...candidate, repoKey: repo.id, baseRef,
    status: 'DEFERRED', root, now: time.now });
  const discover = vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([candidate]);
  const result = await runOvernightShift({ ...time, cwd, repos: [repo], localOnly: true, discover, durationMs: 2000, intervalMs: 1000, marginMs: 0,
    pipelineOptions: async () => ({ runtime, memory: { root, now: time.now } }) });
  expect(result.reason).toBe('DEADLINE');
  expect(discover).toHaveBeenCalledTimes(2);
  expect(time.sleep.mock.calls).toEqual([[1000, undefined], [1000, undefined]]);
  const log = await readFile(join(cwd, 'runs', 'night-shift.log'), 'utf8');
  for (const event of ['STARTUP_CLEANUP', 'DISCOVERY', 'UPGRADE_STARTED', 'SKIPPED_BY_MEMORY', 'PASS_COMPLETED', 'REPORT_WRITTEN']) expect(log).toContain(`[${event}]`);
  expect(log).toMatch(/^\[2026-12-21T22:00:00\.000Z\]/);
  expect(log).toContain('cleaned=1 preserved=2');
  await expect(readFile(join(orphan, 'package.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(pinned.worktreePath, 'package.json'), 'utf8')).toContain('{}');
  expect(await readFile(join(dirty, 'dirty.txt'), 'utf8')).toBe('preserve');
  expect(await readFile(result.artifacts.markdown.path, 'utf8')).toContain('Skipped by memory: 1');
  expect(await readFile(result.artifacts.html.path, 'utf8')).toContain('Skipped by memory: 1');
  expect(await readFile(result.artifacts.json.path, 'utf8')).toContain('"skippedByMemory": 1');
}), 60_000);

it.each(['baseline install failure', 'candidate timeout', 'uncertain timeout'] as const)('isolates or retains %s across candidates and restart', mode => fixture(async cwd => {
  const repo = await repository(cwd);
  repo.testCommand = `"${process.execPath}" --test suite.mjs`;
  await engineerGit(repo.localPath, 'config', 'user.name', 'Fixture');
  await engineerGit(repo.localPath, 'config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(repo.localPath, 'package.json'), JSON.stringify({ dependencies: { broken: '1.0.0', healthy: '1.0.0' } }));
  await writeFile(join(repo.localPath, 'suite.mjs'), "import { test } from 'node:test';\ntest('baseline works', () => {});\n");
  await engineerGit(repo.localPath, 'add', '--all');
  await engineerGit(repo.localPath, 'commit', '-m', 'offline dependencies and suite');
  const time = clock();
  const controller = new AbortController();
  const worktreeRoot = join(cwd, '.worktrees', 'targets');
  const runtime = await createOmegaRuntime({ omegaStateDir: join(cwd, 'omega'), nightshiftLlmApiKey: 'offline-fixture-model-key',
    nightshiftLlmBaseUrl: 'https://fixture.invalid', nightshiftLlmModel: 'fixture' });
  const candidates = ['broken', 'healthy'].map((packageName, index) => ({ repoId: repo.id, packageName, currentVersion: '1.0.0',
    targetVersion: '2.0.0', semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 2 - index,
    idempotencyKey: upgradeKey(repo.id, packageName, '2.0.0') }));
  const ok = { exitCode: 0, timedOut: false, stdout: '', stderr: '', durationMs: 1 };
  let candidateNow = 1_800_000_000_000;
  const installBaseline = vi.fn(async (name: string, path: string) => {
    if (name === 'broken') await stat(join(path, '.git'));
    if (name === 'broken' && mode === 'uncertain timeout') {
      await writeFile(join(path, 'package.json'), '{"unsafePartialMutation":true}');
      candidateNow += 2_000;
      return { ...ok, exitCode: null, timedOut: true };
    }
    return name === 'broken' ? { ...ok, exitCode: 17 } : ok;
  });
  const discover = vi.fn(async () => candidates);
  const runAnalyst = vi.fn(async (id: string) => ({ content: JSON.stringify({ idempotencyKey: id, affectedFiles: [], sonarRiskNotes: [],
    breakingChanges: [], shouldDefer: true, deferReason: 'Fixture stops after successful analysis' }) }));
  const options = { ...time, cwd, repos: [repo], localOnly: true, durationMs: 4000, intervalMs: 1000, marginMs: 0, discover,
    pipelineOptions: (async (_state, { candidate }) => ({ runtime, worktreeRoot,
      ...(mode !== 'baseline install failure' ? { candidateClock: () => candidateNow, candidateBudgetMs: 1000,
        afterPhase: async (phase: string) => { if (mode === 'candidate timeout' && candidate.packageName === 'broken' && phase === 'WORKTREE_READY') candidateNow += 2_000; } } : {}),
      baselineInstaller: path => installBaseline(candidate.packageName, path),
      installer: async () => { throw new Error('The controlled analyst plan needs no upgrade installation'); },
      omegaRunner: () => runAnalyst(candidate.idempotencyKey),
    })) satisfies NonNullable<import('../src/workflows/shift-coordinator.js').ShiftOptions['pipelineOptions']> };
  const first = await runOvernightShift({ ...options, signal: controller.signal, sleep: async ms => {
    await time.sleep(ms);
    if (discover.mock.calls.length === 2) controller.abort();
  } });
  const file = join(cwd, 'runs', first.runId, 'overnight.json');
  const saved = await readOvernightManifest(first.runId, file);
  const firstPass = await (await shiftStateStore(join(cwd, 'runs'), saved.passes[0]!, [repo.localPath])).read();
  if (mode === 'uncertain timeout') {
    expect(first.reason).toBe('RECOVERY_REQUIRED');
    expect(firstPass?.queue).toMatchObject([{ status: 'IN_PROGRESS', outcome: 'RECOVERY_REQUIRED' }, { status: 'PENDING' }]);
    expect(installBaseline.mock.calls.map(([name]) => name)).toEqual(['broken']);
    expect(await readFile(join(installBaseline.mock.calls[0]![1], 'package.json'), 'utf8')).toContain('unsafePartialMutation');
    expect(runAnalyst).not.toHaveBeenCalled();
    return;
  }
  expect(first.reason).toBe('SHUTDOWN');
  const attempted = mode === 'candidate timeout' ? ['healthy'] : ['broken', 'healthy'];
  const outcome = mode === 'candidate timeout' ? 'CANDIDATE_TIMEOUT' : 'BASELINE_PREPARATION_FAILED';
  const reason = mode === 'candidate timeout' ? 'The candidate deadline expired; no unresolved mutation was found.' : 'Baseline dependency preparation failed before analysis.';
  expect(installBaseline.mock.calls.map(([name]) => name)).toEqual(attempted);
  expect(firstPass?.queue).toMatchObject([
    { status: 'FAILED', outcome, failureReason: reason },
    { status: 'COMPLETED', outcome: 'DEFERRED' },
  ]);
  if (mode === 'baseline install failure') {
    await expect(stat(installBaseline.mock.calls[0]![1])).rejects.toMatchObject({ code: 'ENOENT' });
  }
  const resumed = await runOvernightShift(options, first.runId);
  expect(resumed).toMatchObject({ runId: first.runId, reason: 'DEADLINE' });
  expect(await readOvernightManifest(first.runId, file)).toMatchObject({ passes: expect.arrayContaining(saved.passes), stop: 'DEADLINE' });
  expect(discover).toHaveBeenCalledTimes(4);
  expect(installBaseline.mock.calls.map(([name]) => name)).toEqual(attempted);
  expect(runAnalyst.mock.calls).toEqual([[candidates[1]!.idempotencyKey]]);
  expect(await engineerGit(repo.localPath, 'branch', '--list', 'nightshift/*')).toBe('');
  expect((await engineerGit(repo.localPath, 'worktree', 'list', '--porcelain')).match(/^worktree /gm)).toHaveLength(1);
  expect(await readFile(resumed.artifacts.json.path, 'utf8')).toContain(reason);
}), 60_000);

it('trips after three consecutive discovery failures and still reports', () => fixture(async cwd => {
  const repo = await repository(cwd);
  const time = clock();
  const privateDetail = 'raw synthetic prompt and token value';
  const discover = vi.fn(async () => { throw Object.assign(new TypeError(privateDetail), { code: 'ECONNREFUSED' }); });
  const result = await runOvernightShift({ ...time, cwd, repos: [repo], discover, durationMs: 10_000, intervalMs: 1000 });
  expect(result.reason).toBe('CIRCUIT_BREAKER');
  expect(discover).toHaveBeenCalledTimes(3);
  const log = await readFile(join(cwd, 'runs', 'night-shift.log'), 'utf8');
  expect(log).toContain('[CIRCUIT_BREAKER]');
  expect(log).toContain('[PASS_FAILED] fatal=true');
  expect(log).toContain('errorClass=TypeError code=ECONNREFUSED message=Connection refused');
  expect(log).not.toContain(privateDetail);
  expect(await readFile(result.artifacts.markdown.path, 'utf8')).toContain(result.runId);
  expect(await readFile(result.artifacts.json.path, 'utf8')).toContain('CIRCUIT_BREAKER');
}), 60_000);

it('resumes the same overnight shift with only its original remaining duration', () => fixture(async cwd => {
  const repo = await repository(cwd);
  const controller = new AbortController();
  const time = clock();
  const discover = vi.fn(async () => []);
  const options = { ...time, cwd, repos: [repo], discover, durationMs: 4000, intervalMs: 1000, marginMs: 0 };
  const first = await runOvernightShift({ ...options, signal: controller.signal,
    sleep: async ms => { await time.sleep(ms); controller.abort(); } });
  expect(first.reason).toBe('SHUTDOWN');
  await time.sleep(2000); // Two seconds offline, leaving one second before the original deadline.
  const resumed = await runOvernightShift(options, first.runId);
  expect(resumed).toMatchObject({ runId: first.runId, reason: 'DEADLINE' });
  expect(discover).toHaveBeenCalledTimes(2);
  const manifest = await readOvernightManifest(first.runId, join(cwd, 'runs', first.runId, 'overnight.json'));
  expect(Date.parse(manifest.updatedAt) - Date.parse(manifest.startedAt)).toBe(4000);
  expect(manifest.passes).toHaveLength(2);
  expect(await readFile(join(cwd, 'runs', 'night-shift.log'), 'utf8')).toContain('sinceLastCheckpointMs=2000');
}), 60_000);

it.each([false, true])('distinguishes quarantined outcomes from unsafe recovery (unsafe=%s)', unsafe => fixture(async cwd => {
  const repo = await repository(cwd);
  const time = clock();
  const runtime = await createOmegaRuntime({ omegaStateDir: join(cwd, 'omega'), nightshiftLlmApiKey: undefined,
    nightshiftLlmBaseUrl: undefined, nightshiftLlmModel: undefined });
  const statuses = ['LIFECYCLE_FAILED', 'PROMOTION_STATE_UNCERTAIN', 'INVALID_HANDOFF', 'KEPT_DRAFT_HEAD_DRIFT',
    unsafe ? 'RECOVERY_REQUIRED' : 'DEFERRED', 'DEFERRED'] as const;
  const candidates = statuses.map((_, index) => {
    const packageName = `widget-${index}`;
    return { packageName, repoId: repo.id, currentVersion: '1.0.0', targetVersion: '2.0.0', semverDiff: 'major' as const,
      priorityScore: 10 - index, advisoryCount: 0, idempotencyKey: upgradeKey(repo.id, packageName, '2.0.0') };
  });
  const discover = vi.fn().mockResolvedValueOnce(candidates).mockResolvedValue(candidates.slice(0, 4));
  const privatePrompt = 'synthetic private prompt body';
  const run = vi.spyOn(upgradePipeline, 'runUpgradePipeline').mockImplementation(async input => {
    for (const phase of ['WORKTREE_READY', 'ANALYST_COMPLETED', 'ENGINEER_COMPLETED', 'PR_LIFECYCLE_COMPLETED'] as const) {
      await input.afterPhase?.(phase);
    }
    if (input.candidate.packageName === 'widget-0') {
      await runTirionRepair({ worktreePath: repo.localPath, prompt: privatePrompt,
        executor: async () => ({ exitCode: 0, stdout: privatePrompt, stderr: '', timedOut: false, durationMs: 12 }) });
      const head = input.baseRef;
      const numericCredential = '7654321';
      const snapshot = await pollSonarPullRequestGate({ projectKey: repo.sonarProjectKey, pullRequest: '7', expectedHeadSha: head,
        redact: text => text.replaceAll(numericCredential, '[REDACTED]'),
        client: { getPullRequestAnalysis: async () => ({ branch: 'fixture', pullRequestKey: '7', commitSha: head, analysisDate: '2026-12-21T22:00:00Z', qualityGateStatus: 'OK' }),
          getQualityGateDetails: async () => ({ status: 'OK', conditions: [{ metricKey: 'new_violations', status: 'OK', actualValue: numericCredential }] }),
          getProjectIssues: async () => [] } });
      expect(snapshot.newIssuesCount).toBeUndefined();
      expect(JSON.stringify(snapshot)).not.toContain(numericCredential);
    }
    const status = statuses[Number(input.candidate.packageName.slice(-1))]!;
    return { status, candidate: input.candidate, baseRef: input.baseRef, headSha: input.baseRef, runId: input.runId!,
      repoName: repo.name, attemptsUsed: 0, recordedAt: new Date(time.now()).toISOString(), pr: { url: 'https://github.com/fixture/app/pull/7', number: 7 },
      review: { classification: 'REGRESSION_FIXABLE', decision: 'APPROVE', confidence: 0.9, deterministicGatePassed: true,
        canPromoteToReady: true, blockingCodes: [], llmInvoked: true, blockerCount: 0 },
      tokenUsage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 } };
  });
  try {
    const result = await runOvernightShift({ ...time, cwd, repos: [repo], localOnly: true, durationMs: 2000, intervalMs: 1000,
      marginMs: 0, discover, pipelineOptions: async () => ({ runtime }) });
    expect(result.reason).toBe(unsafe ? 'RECOVERY_REQUIRED' : 'DEADLINE');
    expect(run).toHaveBeenCalledTimes(unsafe ? 5 : 6);
    expect(discover).toHaveBeenCalledTimes(unsafe ? 1 : 2);
    const runs = join(cwd, 'runs');
    const manifest = await readOvernightManifest(result.runId, join(runs, result.runId, 'overnight.json'));
    const pass = await (await shiftStateStore(runs, manifest.passes[0]!, [repo.localPath])).read();
    for (const [index, item] of (pass?.queue.slice(0, 4) ?? []).entries()) {
      expect(item).toMatchObject({ status: 'FAILED', outcome: statuses[index], failureReason: expect.any(String) });
    }
    expect(pass?.queue[4]?.status).toBe(unsafe ? 'IN_PROGRESS' : 'COMPLETED');
    const log = await readFile(join(runs, 'night-shift.log'), 'utf8');
    for (const category of ['UPGRADE_STARTED', 'WORKTREE_READY', 'ANALYST_COMPLETED', 'ENGINEER_COMPLETED', 'PR_LIFECYCLE_COMPLETED',
      'TIRION_ATTEMPT', 'SONAR_POLL', 'LIFECYCLE_FAILED']) {
      expect(log.split('\n').some(line => line.includes(`[${category}]`) && line.includes('pkg=widget-0 from=1.0.0 to=2.0.0'))).toBe(true);
    }
    expect(log).toContain('durationMs=12 exitCode=0');
    expect(log).toContain('attempt=1');
    expect(log).toContain('pr=7 verdict=REGRESSION_FIXABLE promptTokens=2 completionTokens=1 totalTokens=3');
    expect(log).not.toContain(privatePrompt);
  } finally { run.mockRestore(); }
}), 60_000);

it('resumes an overnight run when its default log cannot be used', () => fixture(async cwd => {
  const repo = await repository(cwd);
  await writeFile(join(cwd, 'repos.json'), JSON.stringify([repo]));
  const result = await runOvernightShift({ ...clock(), cwd, repos: [repo], durationMs: 1000, intervalMs: 1000,
    localOnly: true, discover: async () => [] });
  const log = join(cwd, 'runs', 'night-shift.log');
  await rm(log);
  await mkdir(log);
  const summary = await runCli(['resume', result.runId, '--local-only'], cwd);
  expect(summary).toContain('Status: RESUMED');
  expect(summary).toContain('Shift log write failures:');
  expect(summary).toContain('morning-report.json');
}), 60_000);

it('counts append failures without blocking later lifecycle events', async () => {
  const failures = trackShiftLogFailures();
  const write = vi.fn().mockRejectedValueOnce(new Error('Synthetic append failure')).mockResolvedValueOnce(undefined);
  const event = failures.wrap(write);
  await event('RESUME_STARTED');
  await event('RESUME_COMPLETED');
  expect(write.mock.calls).toEqual([['RESUME_STARTED'], ['RESUME_COMPLETED']]);
  expect(failures.count()).toBe(1);
});

it('honors shutdown before admission and disposes its signal listeners', () => fixture(async cwd => {
  const before = [process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')];
  const result = await withShutdownSignal(async signal => {
    process.emit('SIGINT');
    return runOvernightShift({ cwd, repos: [], durationMs: 2000, intervalMs: 1000, signal });
  });
  expect(result.reason).toBe('SHUTDOWN');
  expect([process.listenerCount('SIGINT'), process.listenerCount('SIGTERM')]).toEqual(before);
  expect(await readFile(result.artifacts.markdown.path, 'utf8')).toContain(result.runId);
}));

it.each(['deadline', 'shutdown'] as const)('keeps pending candidates resumable at %s cutoff without a breaker error', reason => fixture(async cwd => {
  const repo = await repository(cwd);
  const controller = new AbortController();
  const time = clock();
  const packageName = 'example-dep';
  const pipelineOptions = vi.fn(async () => { throw new Error('Must not admit candidate'); });
  const result = await runOvernightShift({ ...time, cwd, repos: [repo], signal: controller.signal, durationMs: 2000, intervalMs: 1000,
    pipelineOptions, discover: async () => {
      if (reason === 'shutdown') controller.abort();
      return [{ repoId: repo.id, packageName, currentVersion: '1.0.0', targetVersion: '2.0.0', semverDiff: 'major' as const,
        priorityScore: 1, advisoryCount: 0, idempotencyKey: upgradeKey(repo.id, packageName, '2.0.0') }];
    } });
  expect(result.reason).toBe(reason === 'shutdown' ? 'SHUTDOWN' : 'DEADLINE');
  expect(pipelineOptions).not.toHaveBeenCalled();
  const log = await readFile(join(cwd, 'runs', 'night-shift.log'), 'utf8');
  expect(log).toContain('fatal=false consecutiveErrors=0');
  expect(await readFile(result.artifacts.json.path, 'utf8')).toContain('CANDIDATE_CUTOFF');
}), 60_000);

it('redacts configured secrets and rejects traversal and target-local logs', () => fixture(async cwd => {
  const path = join(cwd, 'night.log');
  const secrets = ['github-synthetic', 'github-synthetic-private-suffix', 'sonar-synthetic', 'omni-synthetic'];
  const overlap = ['prefix-synthetic-joint', 'joint-synthetic-tail'];
  const redactingLogger = await createShiftLogger(path, [], [...secrets, ...overlap]);
  await redactingLogger('fixture', 1)('FIXTURE', { repo: `${secrets.join(' ')} prefix-synthetic-joint-synthetic-tail\nnext` });
  const log = await readFile(path, 'utf8');
  for (const secret of secrets) expect(log).not.toContain(secret);
  expect(log).not.toContain('private-suffix');
  expect(log).not.toContain('synthetic-tail');
  expect(log).not.toContain('prefix-synthetic');
  expect(log.trim().split('\n')).toHaveLength(1);
  await expect(runOvernightShift({ cwd, repos: [], durationMs: 2000, intervalMs: 1000, dryRun: true }))
    .rejects.toThrow('Overnight dry runs are not supported');
  await expect(createShiftLogger(`${cwd}/../bad.log`, [], secrets)).rejects.toThrow('Invalid');
  await expect(createShiftLogger(path, [cwd], secrets)).rejects.toThrow('managed repository');
  await expect(runCli(['run', '--duration', '6d'], cwd)).rejects.toThrow('Could not complete shift command');
  await expect(runCli(['run', '--duration=6h', '--interval=0s'], cwd)).rejects.toThrow('Could not complete shift command');
  await expect(runCli(['run', '--duration=6h', '--log-file=../bad.log'], cwd)).rejects.toThrow('Could not complete shift command');
  expect(parseShiftDuration('24h')).toBe(86_400_000);
  expect(() => parseShiftDuration('25h')).toThrow('24 hours');
}));
