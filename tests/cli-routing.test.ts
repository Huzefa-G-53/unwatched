import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { runCommand } from '../src/engine/process-runner.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';
import { createOmegaRuntime } from '../src/integrations/omega-runtime.js';
import { runOvernightShift } from '../src/workflows/overnight-shift.js';
import { runShiftPass } from '../src/workflows/shift-coordinator.js';
import { recordUpgradeMemory } from '../src/workflows/upgrade-memory.js';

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
