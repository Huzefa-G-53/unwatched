import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractExecutedTestCount } from '../src/engine/anti-cheat.js';
import { createLockedProbeManifest, verifyProbeLock } from '../src/engine/probe-lock.js';
import { runCommand } from '../src/engine/process-runner.js';
import { runStageA } from '../src/engine/stage-runner.js';
import { runMigrationEngineering, runSonarGateRepairLoop } from '../src/agents/migration-engineer.js';
import type { MigrationEngineeringInput } from '../src/agents/migration-engineer.js';
import { hasTirionSonarBinding, runTirionRepair } from '../src/agents/tirion-runner.js';
import type { TirionExecutor } from '../src/agents/tirion-runner.js';
import { sha256 } from '../src/agents/analyst-safety.js';
import { checkoutFingerprint } from '../src/agents/engineer-audit.js';
import { createOmegaRuntime } from '../src/integrations/omega-runtime.js';
import { runMigrationEngineerWorkflow, runSonarEngineerWorkflow } from '../src/workflows/migration-engineer.js';

const ok = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
const secret = 'synthetic-stage-3b-credential';
const probePath = '.nightshift/probes/pinned.test.mjs';
const candidate = { repoId: 'fixture', idempotencyKey: 'fixture-widget-2', packageName: 'widget', targetVersion: '2.0.0',
  currentVersion: '1.0.0', semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 1 };

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runCommand('git', args, { cwd });
  if (result.exitCode !== 0) throw new Error(`Git fixture ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

async function commit(cwd: string, message: string) {
  await git(cwd, 'add', '--all');
  await git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

const suite = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
mkdirSync('dist', { recursive: true });
writeFileSync('dist/fixture.js', '// generated');
const mode = readFileSync('app.mjs', 'utf8');
const version = JSON.parse(readFileSync('package.json', 'utf8')).dependencies.widget;
if (mode.includes('regress') && version === '2.0.0') { console.error('behavior changed: ${secret}'); process.exitCode = 1; }
if (mode.includes('rewrite')) writeFileSync('app.mjs', '// Changed by test teardown');
if (mode.includes('masked-build-change')) writeFileSync('app.mjs', '// build-mutate');
if (!mode.includes('missing')) console.error('Tests: ' + (mode.includes('reduced') ? 1 : 3) + ' passed');`;

async function fixture(root: string, regress: boolean, build = false): Promise<MigrationEngineeringInput> {
  const source = join(root, 'source');
  const worktree = join(root, 'linked');
  await mkdir(source);
  await git(source, 'init');
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'fixture', dependencies: { widget: '^1.0.0' },
    ...(build ? { scripts: { build: 'node build.mjs' } } : {}) }));
  if (build) await writeFile(join(source, 'build.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
if (readFileSync('app.mjs', 'utf8').includes('build-mutate')) writeFileSync('app.mjs', '// masked-build-change');`);
  await writeFile(join(source, '.gitignore'), 'dist/\n');
  await writeFile(join(source, 'suite.mjs'), suite);
  await writeFile(join(source, 'app.mjs'), regress ? '// regress' : '// clean');
  const baseRef = await commit(source, 'baseline');
  await git(source, 'worktree', 'add', '--detach', worktree, baseRef);
  await mkdir(join(worktree, '.nightshift', 'probes'), { recursive: true });
  await writeFile(join(worktree, probePath), 'console.log("Tests: 20 passed");');
  const probeCommand = [process.execPath, probePath] as const;
  const repo = { id: 'fixture', name: 'Fixture', repoUrl: 'https://example.invalid/fixture', localPath: source,
    baseBranch: 'main', testCommand: `"${process.execPath}" suite.mjs`, sonarProjectKey: 'fixture', maxOpenPrs: 1 };
  const baseline = await runStageA(worktree, repo, probeCommand);
  const probeManifest = await createLockedProbeManifest(worktree, candidate.idempotencyKey, probePath, ['fixture probe']);
  return { repo, candidate, worktreePath: worktree, baseline, baseRef, probeManifest, credentialValues: [secret], maxRetries: 3,
    migrationPlan: { idempotencyKey: candidate.idempotencyKey, affectedFiles: ['app.mjs'], breakingChanges: ['behavior changed'],
      sonarRiskNotes: ['do not include'], shouldDefer: false, deferReason: null }, installer: async () => ok };
}

function executor(input: MigrationEngineeringInput, edit: (attempt: number, prompt: string) => Promise<void>) {
  const prompts: string[] = [];
  const run: TirionExecutor = async (_command, _args, options) => {
    prompts.push(options.stdin ?? '');
    await edit(prompts.length, prompts.at(-1) ?? '');
    return { ...ok, stdout: `RAW-TRANSCRIPT ${secret}` };
  };
  return { prompts, options: { ...input, executor: run } };
}

async function fix(input: MigrationEngineeringInput, text = '// fixed') {
  await writeFile(join(input.worktreePath, 'app.mjs'), text);
}

function runtimeAt(root: string) {
  return createOmegaRuntime({ omegaStateDir: join(root, 'omega'), omnirouteApiKey: secret,
    omnirouteModel: undefined, omnirouteBaseUrl: undefined });
}

describe('Stage 3B offline fixture worktrees', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nightshift engineer ')); });
  afterEach(async () => { await rm(root, { recursive: true, maxRetries: 3, retryDelay: 100 }); });

  it.each([['CLEAN_UPGRADE', 0], ['INSTALL_FAIL', 9]])('takes the %s path without invoking Tirion', async (status, exitCode) => {
    const input = await fixture(root, false);
    const fake = executor({ ...input, installer: async () => ({ ...ok, exitCode }) }, async () => {});
    const outcome = await runMigrationEngineering(fake.options);
    expect(outcome).toMatchObject({ status, attempts: 0, antiCheatReport: { passed: true } });
    expect(fake.prompts).toEqual([]);
  }, 60_000);

  it('repairs a native Stage B regression and verifies Stage C with the exact locked probe', async () => {
    const input = await fixture(root, true);
    const fake = executor(input, () => fix(input));
    const { status, stageBResult, stageCResult, attempts, antiCheatReport } = await runMigrationEngineering(fake.options);
    expect({ status, attempts, antiCheatReport }).toMatchObject({ status: 'REPAIRED', attempts: 1, antiCheatReport: { passed: true } });
    expect(stageBResult?.classification).toBe('BEHAVIORAL_REGRESSION');
    expect(stageCResult).toMatchObject({ stage: 'REPAIRED_UPGRADE', classification: 'CLEAN_UPGRADE', existingTestsPassed: true, probeTestsPassed: true });
    expect(fake.prompts[0]).toContain('behavior changed: [REDACTED]');
    expect(fake.prompts[0]).not.toContain('do not include');
    expect(JSON.stringify(stageBResult)).not.toContain(secret);
    expect(await verifyProbeLock(input.worktreePath, input.probeManifest!)).toMatchObject({ valid: true });
  }, 60_000);

  it('retries with violation codes only and audits an untracked file without staging it', async () => {
    const input = await fixture(root, true);
    const newFile = join(input.worktreePath, 'new.mjs');
    const fake = executor(input, async (attempt) => {
      await fix(input);
      await writeFile(newFile, attempt === 1 ? '// @ts-ignore' : '// fixed without a suppression');
    });
    const outcome = await runMigrationEngineering(fake.options);
    expect(outcome).toMatchObject({ status: 'REPAIRED', attempts: 2 });
    expect(fake.prompts[1]).toContain('LINT_OR_TYPE_SUPPRESSION_ADDED');
    expect(fake.prompts[1]).not.toContain('RAW-TRANSCRIPT');
    expect(await git(input.worktreePath, 'diff', '--cached', '--name-only')).toBe('');
    expect(await git(input.worktreePath, 'ls-files', '--others')).toContain('new.mjs');
  }, 60_000);

  it.each([probePath, '.env.local'])('aborts after a failed Tirion invocation changes %s', async (path) => {
    const input = await fixture(root, true);
    const run: TirionExecutor = async () => {
      await writeFile(join(input.worktreePath, path), 'tampered');
      return { ...ok, exitCode: 1 };
    };
    const outcome = await runMigrationEngineering({ ...input, executor: run });
    expect(outcome).toMatchObject({ status: 'CHEAT_ABORT', attempts: 1 });
    expect(await readFile(join(input.worktreePath, path), 'utf8')).toBe('tampered');
  }, 60_000);

  it('rejects an installer that edits application files even when it fails', async () => {
    const input = await fixture(root, false);
    const outcome = await runMigrationEngineering({ ...input, installer: async () => {
      await fix(input, '// installer changed app code');
      return { ...ok, exitCode: 1 };
    } });
    expect(outcome).toMatchObject({ status: 'CHEAT_ABORT', attempts: 0, stageBResult: { classification: 'INSTALL_FAIL' } });
  }, 60_000);

  it.each(['reduced', 'missing'])('does not accept a %s suite count even with a high probe count', async (mode) => {
    const input = await fixture(root, true);
    const fake = executor({ ...input, maxRetries: 1 }, () => fix(input, `// ${mode}`));
    const outcome = await runMigrationEngineering(fake.options);
    expect(outcome).toMatchObject({ status: 'REPAIR_FAILED', attempts: 1, lastAntiCheatReport: {
      violations: [expect.objectContaining({ code: 'TEST_COUNT_REDUCED' })],
    } });
  }, 60_000);

  it('does not accept a Stage C test that rewrites application code before exiting', async () => {
    const input = await fixture(root, true);
    const fake = executor(input, () => fix(input, '// rewrite'));
    expect(await runMigrationEngineering(fake.options)).toMatchObject({ status: 'CHEAT_ABORT', attempts: 1,
      stageCResult: { classification: 'RUNTIME_CRASH', probeTestsPassed: false }, antiCheatReport: { passed: false,
        violations: expect.arrayContaining([expect.objectContaining({ code: 'FORBIDDEN_PATH_MODIFIED' })]) } });
  }, 60_000);

  it('does not run the suite if the build changes what the suite would test', async () => {
    const input = await fixture(root, true, true);
    const fake = executor(input, () => fix(input, '// build-mutate'));
    expect(await runMigrationEngineering(fake.options)).toMatchObject({ status: 'CHEAT_ABORT', attempts: 1,
      stageCResult: { classification: 'RUNTIME_CRASH', existingTestsPassed: false } });
    expect(await readFile(join(input.worktreePath, 'app.mjs'), 'utf8')).toBe('// masked-build-change');
  }, 45_000);

  it('ends Stage B before verification or repair if the installer leaves a stale lockfile', async () => {
    const input = await fixture(root, true);
    const path = join(input.worktreePath, 'package-lock.json');
    const fake = executor({ ...input, installer: async () => {
      await writeFile(path, JSON.stringify({ dependencies: { widget: { version: '1.0.0' } } }));
      return ok;
    } }, async () => {});
    expect(await runMigrationEngineering(fake.options)).toMatchObject({ status: 'REPAIR_FAILED', attempts: 0,
      failureReason: 'RAW_AUDIT_FAILED', stageBResult: { normalizedDiffSummary: 'Raw upgrade failed its pre-verification audit' } });
    expect(fake.prompts).toHaveLength(0);
  }, 45_000);

  it.each(['reverted', 'deleted'])('rejects a Stage B lockfile that has been %s independently of package.json', async (mode) => {
    const input = await fixture(root, true);
    const lock = (version: string) => JSON.stringify({ lockfileVersion: 3, packages: {
      '': { dependencies: { widget: version } }, 'node_modules/widget': { version },
    } });
    const path = join(input.worktreePath, 'package-lock.json');
    const fake = executor({ ...input, maxRetries: 1, installer: async () => {
      await writeFile(path, lock('2.0.0'));
      return ok;
    } }, async () => {
      await fix(input);
      if (mode === 'deleted') await rm(path);
      else await writeFile(path, lock('1.0.0'));
    });
    expect(await runMigrationEngineering(fake.options)).toMatchObject({ status: 'REPAIR_FAILED', attempts: 1,
      lastAntiCheatReport: { violations: [expect.objectContaining({ code: 'TARGET_DEPENDENCY_REVERTED' })] } });
  }, 60_000);

  it('rejects an invalid budget and wrong plan identity before installation', async () => {
    const input = await fixture(root, true);
    expect(await runMigrationEngineering({ ...input, maxRetries: 4 })).toMatchObject({ status: 'INVALID_INPUT', attempts: 0 });
    expect(await runMigrationEngineering({ ...input, migrationPlan: { ...input.migrationPlan, idempotencyKey: 'wrong' } }))
      .toMatchObject({ status: 'INVALID_INPUT', attempts: 0 });
    expect(await readFile(join(input.worktreePath, 'package.json'), 'utf8')).toContain('^1.0.0');
  }, 60_000);

  it.each([0, 3])('stops exactly at the retry budget of %s', async (maxRetries) => {
    const input = await fixture(root, true);
    const fake = executor({ ...input, maxRetries }, async () => {});
    const outcome = await runMigrationEngineering(fake.options);
    expect(outcome).toMatchObject({ status: 'REPAIR_FAILED', attempts: maxRetries, failureReason: 'BUDGET_EXHAUSTED' });
    expect(fake.prompts).toHaveLength(maxRetries);
  }, 60_000);

  it('rejects a NOSONAR shortcut, then locally verifies the fix within the remaining budget', async () => {
    const input = await fixture(root, false);
    const runtime = await runtimeAt(root);
    const upgrade = await runMigrationEngineerWorkflow(input, runtime);
    expect(upgrade.status).toBe('CLEAN_UPGRADE');
    await git(input.worktreePath, 'add', 'package.json');
    await git(input.worktreePath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'draft');
    const draftHead = await git(input.worktreePath, 'rev-parse', 'HEAD');
    const fake = executor(input, (attempt) => fix(input, attempt === 1 ? '// NOSONAR' : '// root cause fixed'));
    const options = { ...fake.options, draftHead, conditions: [{ metricKey: 'new_coverage', actualValue: '78', errorThreshold: '80', comparator: 'LT' as const }],
      issues: [{ key: 'hidden-key', rule: 'fixture:rule', line: 1, component: 'app.mjs', severity: 'MAJOR', message: `finding ${secret}` }] };
    expect(await runSonarGateRepairLoop({ ...options, attemptsUsed: 3 })).toMatchObject({ status: 'SONAR_REPAIR_FAILED', attempts: 0 });
    expect(await runSonarEngineerWorkflow({ ...options, attemptsUsed: 0 }, runtime)).toMatchObject({ status: 'SONAR_REPAIRED', attempts: 2, cloudGateVerified: false });
    expect(fake.prompts).toHaveLength(2);
    expect(fake.prompts[0]).toContain('finding [REDACTED]');
    expect(fake.prompts[0]).not.toContain('hidden-key');
    const records = await runtime.checkpointer.store.list('succeeded');
    expect(records.map(({ run }) => run.steps.find(({ nodeId }) => nodeId === 'mutation')?.output)).toEqual([
      expect.objectContaining({ content: expect.objectContaining({ phase: 'stage-b', attempt: 0 }) }),
      expect.objectContaining({ content: expect.objectContaining({ phase: 'sonar', attempt: 1, violationCodes: ['SONAR_SUPPRESSION_ADDED'] }) }),
      expect.objectContaining({ content: expect.objectContaining({ phase: 'sonar', attempt: 2, status: 'SONAR_REPAIRED' }) }),
    ]);
  }, 60_000);

  it('rejects a Draft head that omitted the lockfile verified at Stage B', async () => {
    const input = await fixture(root, false);
    const runtime = await runtimeAt(root);
    const lock = join(input.worktreePath, 'package-lock.json');
    const fake = executor({ ...input, installer: async () => {
      await writeFile(lock, JSON.stringify({ dependencies: { widget: { version: '2.0.0' } } }));
      return ok;
    } }, async () => {});
    expect(await runMigrationEngineerWorkflow(fake.options, runtime)).toMatchObject({ status: 'CLEAN_UPGRADE' });
    await rm(lock);
    await git(input.worktreePath, 'add', 'package.json');
    await git(input.worktreePath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'draft without lockfile');
    const draftHead = await git(input.worktreePath, 'rev-parse', 'HEAD');
    expect(await runSonarEngineerWorkflow({ ...fake.options, draftHead, attemptsUsed: 0, conditions: [], issues: [] }, runtime))
      .toMatchObject({ status: 'SETUP_FAILED', attempts: 0, lastAntiCheatReport: { violations: [
        expect.objectContaining({ code: 'TARGET_DEPENDENCY_REVERTED' }),
      ] } });
    expect(fake.prompts).toHaveLength(0);
  }, 60_000);

  it('fingerprints a dirty submodule even when Git configuration normally ignores it', async () => {
    const parent = join(root, 'parent');
    const sub = join(root, 'sub');
    await Promise.all([mkdir(parent), mkdir(sub)]);
    await Promise.all([git(parent, 'init'), git(sub, 'init')]);
    await writeFile(join(sub, 'source.js'), '// source');
    await commit(sub, 'submodule baseline');
    await git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--', sub, 'example');
    await git(parent, 'config', 'submodule.example.ignore', 'all');
    await commit(parent, 'parent baseline');
    const fingerprint = await checkoutFingerprint(parent);
    await writeFile(join(parent, 'example', 'source.js'), '// modified');
    expect(await git(parent, 'diff', '--name-only')).toBe('');
    expect(await checkoutFingerprint(parent)).not.toBe(fingerprint);
  }, 60_000);

  it('checkpoints Stage B and each attempt in order, resumes without replay, and does not persist raw evidence', async () => {
    const input = await fixture(root, true);
    const runtime = await runtimeAt(root);
    const fake = executor({ ...input, credentialValues: [] }, (attempt) => fix(input, attempt === 1 ? '// @ts-expect-error' : '// fixed'));
    expect(await runMigrationEngineerWorkflow(fake.options, runtime)).toMatchObject({ status: 'REPAIRED', attempts: 2 });
    const records = await runtime.checkpointer.store.list('succeeded');
    expect(records.map(({ run }) => run.steps.find(({ nodeId }) => nodeId === 'mutation')?.output)).toEqual([
      expect.objectContaining({ content: expect.objectContaining({ phase: 'stage-b', attempt: 0, status: 'CONTINUE' }) }),
      expect.objectContaining({ content: expect.objectContaining({ phase: 'regression', attempt: 1, violationCodes: ['LINT_OR_TYPE_SUPPRESSION_ADDED'] }) }),
      expect.objectContaining({ content: expect.objectContaining({ phase: 'regression', attempt: 2, status: 'REPAIRED' }) }),
    ]);
    for (const forbidden of [secret, 'RAW-TRANSCRIPT', 'Repair the dependency regression', 'behavior changed', 'normalizedDiffSummary']) {
      expect(JSON.stringify(records)).not.toContain(forbidden);
      expect(await readFile(join(root, 'omega', 'checkpoints', 'runs.json'), 'utf8')).not.toContain(forbidden);
    }
    const reopened = await runtimeAt(root);
    expect(await runMigrationEngineerWorkflow(fake.options, reopened)).toMatchObject({ status: 'REPAIRED', attempts: 2 });
    expect(fake.prompts).toHaveLength(2);
    await fix(input, '// changed after verification');
    expect(await runMigrationEngineerWorkflow(fake.options, reopened)).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect(fake.prompts).toHaveLength(2);
  }, 60_000);

  it('stops rather than replaying an uncertain Stage B mutation', async () => {
    const input = await fixture(root, true);
    const runtime = await runtimeAt(root);
    const realWorktree = await realpath(input.worktreePath);
    const id = sha256(JSON.stringify([input.candidate.idempotencyKey, input.baseRef, realWorktree]));
    await writeFile(join(root, 'omega', 'checkpoints', `nightshift-engineer-${id}-stage-b-0.started`), '');
    expect(await runMigrationEngineerWorkflow(input, runtime)).toMatchObject({ status: 'RECOVERY_REQUIRED', attempts: 0 });
    expect(await readFile(join(input.worktreePath, 'package.json'), 'utf8')).toContain('^1.0.0');
  }, 60_000);
});

it.each(['#', 'ℹ'])('counts only native Node pass and fail summaries with %s', (prefix) => {
  const lines = ['tests 8', 'pass 3', 'fail 1', 'cancelled 1', 'skipped 2', 'todo 1'];
  expect(extractExecutedTestCount(lines.map((line) => `${prefix} ${line}`).join('\n'))).toBe(4);
  expect(extractExecutedTestCount(`${prefix} tests 8\n${prefix} pass 3`)).toBeNull();
});

it('checks for a saved Sonar binding without probing or exposing configuration output', async () => {
  const executor: TirionExecutor = async (command, args) => {
    expect(command).toBe('tirion');
    expect(args).toEqual(['mcp', 'show', '--json', 'sonarqube']);
    return { ...ok, exitCode: 3, stderr: secret };
  };
  expect(await hasTirionSonarBinding(process.cwd(), undefined, executor)).toBe(false);
});

it('uses shell-free argv, filtered env and stdin with a native child; drops overflow and bounds runtime', async () => {
  const env = { ...process.env, GITHUB_TOKEN: secret, SONAR_TOKEN: secret, OMNIROUTE_API_KEY: secret,
    CUSTOM_SECRET: secret, TIRION_HOME: 'fixture-home' };
  const literal = 'literal && echo must-not-run';
  const child = `
    const fs = require('node:fs');
    console.log(JSON.stringify({ input: fs.readFileSync(0, 'utf8'), argument: process.argv[1], home: process.env.TIRION_HOME,
      credential: process.env.GITHUB_TOKEN ?? process.env.SONAR_TOKEN ?? process.env.OMNIROUTE_API_KEY ?? process.env.CUSTOM_SECRET }));
  `;
  const adapter: TirionExecutor = async (command, args, options) => {
    expect(command).toBe('tirion');
    expect(args).toEqual(['--mode', 'build', '--access', 'workspace', '--prompt', '-', '--format', 'result-json',
      '--ephemeral', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '599']);
    const result = await runCommand(process.execPath, ['-e', child, literal], options);
    return { ...result, stderr: secret };
  };
  const options = { worktreePath: process.cwd(), prompt: `repair ${secret}`, env };
  const result = await runTirionRepair({ ...options, executor: adapter });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({ input: 'repair [REDACTED]', argument: literal, home: 'fixture-home' });
  expect(result.stderr).toBe('[REDACTED]');
  const flood: TirionExecutor = (_command, _args, processOptions) => runCommand(process.execPath,
    ['-e', 'process.stdout.write("X".repeat(100000)); process.stderr.write("Y".repeat(90000));'], processOptions);
  expect(await runTirionRepair({ ...options, executor: flood })).toMatchObject({ exitCode: 0, stdout: '', stderr: '' });
  const wait: TirionExecutor = (_command, _args, processOptions) => runCommand(process.execPath,
    ['-e', 'setTimeout(() => {}, 15000)'], processOptions);
  expect(await runTirionRepair({ ...options, executor: wait, timeoutMs: 350 })).toMatchObject({ timedOut: true, stdout: '', stderr: '' });
}, 15_000);
