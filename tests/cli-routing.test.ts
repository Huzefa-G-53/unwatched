import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config/loader.js';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { runCommand } from '../src/engine/process-runner.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';
import { createOmegaRuntime } from '../src/integrations/omega-runtime.js';
import { runOvernightShift } from '../src/workflows/overnight-shift.js';
import { runShiftPass } from '../src/workflows/shift-coordinator.js';
import { recordUpgradeMemory } from '../src/workflows/upgrade-memory.js';
import * as upgradePipeline from '../src/workflows/upgrade-pipeline.js';

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const cli = (cwd: string, ...args: string[]) => runCommand(process.execPath,
  ['--import', import.meta.resolve('tsx'), entry, ...args], { cwd, timeoutMs: 20_000 });

async function fixture<T>(use: (cwd: string, repo: Awaited<ReturnType<typeof repository>>) => Promise<T>) {
  const cwd = await mkdtemp(join(tmpdir(), 'nightshift-cli-routing-'));
  try { return await use(cwd, await repository(cwd)); }
  finally { await rm(cwd, { recursive: true, force: true }); }
}

async function repository(cwd: string) {
  const localPath = join(cwd, 'target');
  await mkdir(localPath);
  await engineerGit(localPath, 'init', '-b', 'main');
  await writeFile(join(localPath, 'package.json'), '{}');
  await engineerGit(localPath, 'add', '.');
  await engineerGit(localPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'baseline');
  const repo = { id: 'fixture', name: 'Fixture', localPath, repoUrl: 'https://github.com/fixture/app', baseBranch: 'main',
    testCommand: 'node --test', sonarProjectKey: 'fixture-app', maxOpenPrs: 3 };
  await writeFile(join(cwd, 'repos.json'), JSON.stringify([repo]));
  return repo;
}

it('routes positional single-pass UUID commands through the public CLI without repeating completed work', () => fixture(async (cwd, repo) => {
  const runtime = await createOmegaRuntime({ omegaStateDir: join(cwd, 'omega'), nightshiftLlmApiKey: undefined,
    nightshiftLlmBaseUrl: undefined, nightshiftLlmModel: undefined });
  const candidate = { repoId: repo.id, packageName: 'fixture-package', currentVersion: '1.0.0', targetVersion: '2.0.0',
    semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 1, idempotencyKey: upgradeKey(repo.id, 'fixture-package', '2.0.0') };
  const baseRef = (await engineerGit(repo.localPath, 'rev-parse', 'HEAD')).trim();
  const root = join(cwd, 'memory');
  await recordUpgradeMemory({ ...candidate, repoKey: repo.id, baseRef, status: 'DEFERRED', root });
  const { runId, state } = await runShiftPass({ cwd, repos: [repo], localOnly: true, discover: async () => [candidate],
    pipelineOptions: async () => ({ runtime, memory: { root } }) });
  expect(state.queue).toMatchObject([{ status: 'COMPLETED', outcome: 'SKIPPED_BY_MEMORY' }]);
  const file = join(cwd, 'runs', runId, 'shift.json');
  const original = await readFile(file, 'utf8');
  for (let attempt = 0; attempt < 2; attempt++) {
    const resumed = await cli(cwd, 'resume', runId);
    expect(resumed.stderr).toBe('');
    expect(resumed).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('Status: COMPLETED') });
    expect(await readFile(file, 'utf8')).toBe(original);
  }
  for (const args of [['report', runId], ['report']]) {
    expect(await cli(cwd, ...args)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('morning-report.md') });
    expect(await readFile(join(cwd, 'runs', runId, 'morning-report.md'), 'utf8')).toContain('Skipped by memory: 1');
  }
}), 90_000);

it('returns a nonzero single-pass recovery result with resumable state and a report', () => fixture(async (cwd, repo) => {
  const config = await loadConfig({ cwd });
  const runtime = await createOmegaRuntime(config);
  const candidate = { repoId: repo.id, packageName: 'fixture-package', currentVersion: '1.0.0', targetVersion: '2.0.0',
    semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 1, idempotencyKey: upgradeKey(repo.id, 'fixture-package', '2.0.0') };
  const branch = `nightshift/${candidate.idempotencyKey}`;
  await engineerGit(repo.localPath, 'branch', branch);
  const { runId } = await runShiftPass({ cwd, repos: config.repos, localOnly: true, discover: async () => [candidate],
    pipelineOptions: async () => ({ runtime, worktreeRoot: join(cwd, '.worktrees/targets') }) });
  const state = join(cwd, 'runs', runId, 'shift.json');
  const before = JSON.parse(await readFile(state, 'utf8'));
  // Seed a stopped owner for the fixture; the test worker itself is still alive.
  const stopped = await runCommand(process.execPath, ['-p', 'process.pid'], { cwd });
  expect(stopped.exitCode).toBe(0);
  await writeFile(state, JSON.stringify({ ...before, ownerPid: Number(stopped.stdout.trim()),
    processStartTime: undefined, recordedUptimeSec: undefined }));
  const output = join(cwd, 'recovery-report');
  // Exercise the executable's error-to-exit-code path, not just a thrown library error.
  const resumed = await cli(cwd, 'resume', runId, '--output-dir', output);
  expect(resumed.exitCode, `${resumed.stdout}${resumed.stderr}`).toBe(1);
  expect(resumed.stderr).toContain(`Run: ${runId}\nStatus: RECOVERY_REQUIRED`);
  expect(resumed.stderr).toContain('BRANCH_CONFLICT');
  expect(resumed.stderr).toContain(`resume ${runId}`);
  expect(await readFile(join(output, 'morning-report.md'), 'utf8')).toContain(runId);
  expect(JSON.parse(await readFile(state, 'utf8'))).toMatchObject({ runId, status: 'RUNNING', queue: [
    { pipelineRunId: before.queue[0].pipelineRunId, checkpointBinding: before.queue[0].checkpointBinding,
      status: 'IN_PROGRESS', outcome: 'RECOVERY_REQUIRED', worktreeFailure: 'BRANCH_CONFLICT' },
  ] });
  expect(await engineerGit(repo.localPath, 'branch', '--list', branch)).toContain(branch);
}), 90_000);

async function resumable(cwd: string, localOnly: boolean, failures = 0) {
  const signal = new AbortController();
  let clock = Date.now();
  let passes = 0;
  const { repos } = await loadConfig({ cwd });
  const initial = await runOvernightShift({ cwd, repos, localOnly, signal: signal.signal, durationMs: 60_000,
    intervalMs: 1000, marginMs: 0, now: () => clock, monotonicNow: () => clock,
    discover: async () => { if (failures) throw new Error('offline discovery failure'); return []; },
    sleep: async ms => { clock += ms; if (++passes >= Math.max(failures, 1)) signal.abort(); } });
  expect(initial.reason).toBe('SHUTDOWN');
  return { ...initial, path: join(cwd, 'runs', initial.runId, 'overnight.json') };
}

it('rejects local-only on an active publishing resume before any side effects', () => fixture(async (cwd, repo) => {
  const initial = await resumable(cwd, false);
  const output = join(cwd, 'new-output');
  const log = join(cwd, 'runs', 'night-shift.log');
  const before = await Promise.all([readFile(initial.path, 'utf8'), readFile(log, 'utf8'), engineerGit(repo.localPath, 'worktree', 'list', '--porcelain'),
    engineerGit(repo.localPath, 'show-ref'), engineerGit(repo.localPath, 'status', '--porcelain')]);
  const discover = vi.fn(async () => { process.emit('SIGINT'); return []; });
  const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request'));
  try {
    await expect(runCli(['resume', initial.runId, '--local-only', '--output-dir', output], cwd, discover))
      .rejects.toThrow('Cannot resume a publishing shift with --local-only');
    expect(discover).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
    expect(await Promise.all([readFile(initial.path, 'utf8'), readFile(log, 'utf8'), engineerGit(repo.localPath, 'worktree', 'list', '--porcelain'),
      engineerGit(repo.localPath, 'show-ref'), engineerGit(repo.localPath, 'status', '--porcelain')])).toEqual(before);
    await expect(stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(cwd, '.omega'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { network.mockRestore(); }
}), 60_000);

it('resumes a local-only overnight without the flag and preserves log warnings and output location', () => fixture(async cwd => {
  const initial = await resumable(cwd, true);
  const log = join(cwd, 'runs', 'night-shift.log');
  await rm(log);
  await mkdir(log);
  const output = join(cwd, 'resumed-output');
  const discover = vi.fn(async () => { process.emit('SIGINT'); return []; });
  const before = JSON.parse(await readFile(initial.path, 'utf8'));
  const summary = await runCli(['resume', initial.runId, '--output-dir', output], cwd, discover);
  expect(summary).toContain('Status: SHUTDOWN');
  expect(summary).toContain('Shift log write failures:');
  expect(summary).toContain(join(output, 'morning-report.json'));
  expect(discover).toHaveBeenCalledOnce();
  const saved = JSON.parse(await readFile(initial.path, 'utf8'));
  expect(saved).toMatchObject({ startedAt: before.startedAt, policy: before.policy, stop: 'SHUTDOWN' });
  expect(saved.passes.slice(0, -1)).toEqual(before.passes);
  const pass = JSON.parse(await readFile(join(cwd, 'runs', saved.passes.at(-1), 'shift.json'), 'utf8'));
  expect(pass.mode).toBe('local-only');
}), 60_000);

it('fails public overnight resume when the persisted circuit breaker trips', () => fixture(async cwd => {
  const initial = await resumable(cwd, true, 2);
  const discover = vi.fn(async () => { throw new Error('offline discovery failure'); });
  await expect(runCli(['resume', initial.runId], cwd, discover)).rejects.toThrow('Status: CIRCUIT_BREAKER');
  expect(discover).toHaveBeenCalledOnce();
  expect(JSON.parse(await readFile(initial.path, 'utf8'))).toMatchObject({ consecutive: 3, stop: 'CIRCUIT_BREAKER' });
}), 60_000);

it('fails public overnight resume when a candidate requires recovery', () => fixture(async (cwd, repo) => {
  const initial = await resumable(cwd, true);
  const candidate = { repoId: repo.id, packageName: 'fixture', currentVersion: '1.0.0', targetVersion: '2.0.0',
    semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 1, idempotencyKey: upgradeKey(repo.id, 'fixture', '2.0.0') };
  const pipeline = vi.spyOn(upgradePipeline, 'runUpgradePipeline').mockImplementation(async input => ({
    status: 'RECOVERY_REQUIRED', candidate, baseRef: input.baseRef, headSha: null, runId: input.runId,
    repoName: repo.name, attemptsUsed: 0, recordedAt: new Date().toISOString(),
  }));
  try {
    await expect(runCli(['resume', initial.runId], cwd, async () => [candidate])).rejects.toThrow('Status: RECOVERY_REQUIRED');
    expect(pipeline).toHaveBeenCalledOnce();
    expect(pipeline.mock.calls[0]?.[0].publishPr).toBe(false);
    expect(JSON.parse(await readFile(initial.path, 'utf8'))).toMatchObject({ stop: 'RECOVERY_REQUIRED' });
  } finally { pipeline.mockRestore(); }
}), 60_000);

it('routes positional overnight UUIDs and rejects corrupt, missing, malformed and redirected modern state', () => fixture(async (cwd, repo) => {
  let clock = Date.now();
  const { runId } = await runOvernightShift({ cwd, repos: [repo], localOnly: true, discover: async () => [],
    durationMs: 1000, intervalMs: 1000, marginMs: 0, now: () => clock, monotonicNow: () => clock,
    sleep: async ms => { clock += ms; } });
  expect(await cli(cwd, 'report', runId)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('morning-report.md') });
  expect(await cli(cwd, 'resume', runId)).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('Status: RESUMED') });
  const dir = join(cwd, 'runs', runId);
  await writeFile(join(dir, 'overnight.json'), 'broken');
  await writeFile(join(dir, 'events.jsonl'), 'must not be read as legacy');
  expect(await cli(cwd, 'report', runId)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('incompatible') });
  expect(await cli(cwd, 'resume', randomUUID())).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('not found') });
  expect(await cli(cwd, 'report', '../target', '--output-dir', cwd)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('Invalid runId') });
  const redirect = randomUUID();
  await symlink(dir, join(cwd, 'runs', redirect), process.platform === 'win32' ? 'junction' : 'dir');
  expect(await cli(cwd, 'report', redirect)).toMatchObject({ exitCode: 1, stderr: expect.stringContaining('incompatible') });
}), 90_000);
