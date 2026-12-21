import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  const runtime = await createOmegaRuntime({ omegaStateDir: join(cwd, 'omega'), omnirouteApiKey: undefined,
    omnirouteBaseUrl: undefined, omnirouteModel: undefined });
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

it('trips after three consecutive discovery failures and still reports', () => fixture(async cwd => {
  const repo = await repository(cwd);
  const time = clock();
  const discover = vi.fn(async () => { throw new Error('Synthetic provider failure'); });
  const result = await runOvernightShift({ ...time, cwd, repos: [repo], discover, durationMs: 10_000, intervalMs: 1000 });
  expect(result.reason).toBe('CIRCUIT_BREAKER');
  expect(discover).toHaveBeenCalledTimes(3);
  expect(await readFile(join(cwd, 'runs', 'night-shift.log'), 'utf8')).toContain('[CIRCUIT_BREAKER]');
  expect(await readFile(result.artifacts.markdown.path, 'utf8')).toContain(result.runId);
  expect(await readFile(result.artifacts.json.path, 'utf8')).toContain('CIRCUIT_BREAKER');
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
