import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessTerminationUnconfirmed } from '../src/engine/process-tree.js';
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
import { checkoutMutationLeasePath } from '../src/workflows/pr-lifecycle-journal.js';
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
  return createOmegaRuntime({ omegaStateDir: join(root, 'omega'), nightshiftLlmApiKey: secret,
    nightshiftLlmModel: undefined, nightshiftLlmBaseUrl: undefined });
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

  it.each(['weakens suite', 'deletes suite', 'adds unrelated application file'])('blocks immutable verification or scope violations: %s', async scenario => {
    const input = await fixture(root, true);
    const { options } = executor(input, async () => {
      if (scenario === 'deletes suite') await rm(join(input.worktreePath, 'suite.mjs'));
      else if (scenario === 'weakens suite') await writeFile(join(input.worktreePath, 'suite.mjs'), 'console.log("Tests: 3 passed");');
      else await writeFile(join(input.worktreePath, 'unrelated.mjs'), 'export const unrelated = true;');
    });
    const result = await runMigrationEngineering(options);
    expect(result).toMatchObject({ status: 'CHEAT_ABORT', attempts: 1,
      antiCheatReport: { violations: expect.arrayContaining([expect.objectContaining({ code: 'FORBIDDEN_PATH_MODIFIED' })]) } });
  });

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

  it('retries with violation codes only when an authorized file adds a suppression', async () => {
    const input = await fixture(root, true);
    const fake = executor(input, attempt => fix(input, attempt === 1 ? '// @ts-ignore' : '// fixed without a suppression'));
    const outcome = await runMigrationEngineering(fake.options);
    expect(outcome).toMatchObject({ status: 'REPAIRED', attempts: 2 });
    expect(fake.prompts[1]).toContain('LINT_OR_TYPE_SUPPRESSION_ADDED');
    expect(fake.prompts[1]).not.toContain('RAW-TRANSCRIPT');
    expect(await git(input.worktreePath, 'diff', '--cached', '--name-only')).toBe('');
  }, 60_000);

  it('audits an unauthorized untracked file without staging it or retrying', async () => {
    const input = await fixture(root, true);
    const fake = executor(input, async () => {
      await fix(input);
      await writeFile(join(input.worktreePath, 'new.mjs'), '// @ts-ignore');
    });
    expect(await runMigrationEngineering(fake.options)).toMatchObject({ status: 'CHEAT_ABORT', attempts: 1 });
    expect(fake.prompts).toHaveLength(1);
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

  it('never offers a test file to Tirion and rejects an edit to one', async () => {
    const input = await fixture(root, true);
    await mkdir(join(input.worktreePath, 'test'), { recursive: true });
    const withTests = { ...input, migrationPlan: { ...input.migrationPlan, affectedFiles: ['app.mjs', 'suite.mjs', 'test/app.test.js'] } };
    const fake = executor({ ...withTests, maxRetries: 1 }, async () => { await writeFile(join(input.worktreePath, 'suite.mjs'), 'console.log("Tests: 3 passed");'); });
    const outcome = await runMigrationEngineering(fake.options);
    expect(outcome).toMatchObject({ status: 'CHEAT_ABORT' });
    const prompt = fake.prompts[0] ?? '';
    expect(prompt).toContain('"affectedFiles":["app.mjs"]');
    expect(prompt).not.toContain('test/app.test.js');
    expect(prompt).toContain('Never create, edit, rename or delete any test, spec, fixture or snapshot file');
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
    const id = sha256(JSON.stringify([input.candidate.idempotencyKey, input.baseRef, await realpath(input.worktreePath)]));
    const reservation = JSON.parse(await readFile(join(root, 'omega', 'checkpoints', `nightshift-engineer-${id}-regression-1.started`), 'utf8')) as unknown;
    expect(reservation).toMatchObject({ version: 1, ownerPid: process.pid, generation: 0, phase: 'regression', attempt: 1,
      baselineCommit: input.baseRef, head: input.baseRef, indexTree: expect.stringMatching(/^[a-f0-9]{40}$/),
      worktreeTree: expect.stringMatching(/^[a-f0-9]{40}$/), fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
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

  it('restores an interrupted regression from its guarded reservation once', async () => {
    const input = await fixture(root, true);
    const runtime = await runtimeAt(root);
    const dead = async () => Number((await runCommand(process.execPath, ['-p', 'process.pid'], { cwd: root })).stdout.trim());
    const ownerPid = await dead();
    const childPid = await dead();
    const recovered = executor(input, async () => {
      expect(await readFile(join(input.worktreePath, 'app.mjs'), 'utf8')).not.toContain('half-written');
      await fix(input);
    });
    const interrupted: TirionExecutor = async (_command, _args, options) => {
      await options.onSpawn?.(childPid);
      await fix(input, '// half-written');
      return { ...ok, exitCode: null };
    };
    // Simulate hard loss at the last durable boundary, before the SDK can checkpoint a result.
    const interruptedInput = { ...input, executor: interrupted, verifyRecoveryArchive: async () => undefined };
    const thread = sha256(JSON.stringify([input.candidate.idempotencyKey, input.baseRef, await realpath(input.worktreePath)]));
    const marker = join(root, 'omega', 'checkpoints', `nightshift-engineer-${thread}-regression-1.started`);
    const stop = new Error('fixture interruption');
    const crash: TirionExecutor = async (...args) => {
      await interrupted(...args);
      throw new ProcessTerminationUnconfirmed();
    };
    expect(await runMigrationEngineerWorkflow({ ...interruptedInput, executor: crash }, runtime)).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    const lease = await checkoutMutationLeasePath(input.worktreePath);
    expect((await stat(join(lease, 'writer-unconfirmed'))).isFile()).toBe(true);
    // Simulate that the owning process exited while leaving the writer-unconfirmed fence in place.
    for (const name of (await readdir(lease)).filter(entry => entry.startsWith('owner-'))) await unlink(join(lease, name));
    await writeFile(join(lease, `owner-${ownerPid}-00000000-0000-0000-0000-000000000001`), JSON.stringify({ ownerPid }));
    const old = JSON.parse(await readFile(marker, 'utf8')) as Record<string, unknown>;
    await writeFile(marker, JSON.stringify({ ...old, ownerPid, worktreeTree: old.indexTree }));
    expect(await runMigrationEngineerWorkflow(interruptedInput, await runtimeAt(root))).toMatchObject({ status: 'RECOVERY_REQUIRED' });
    expect((await stat(join(lease, 'writer-unconfirmed'))).isFile()).toBe(true);
    expect(await readFile(join(input.worktreePath, 'app.mjs'), 'utf8')).toContain('half-written');
    await writeFile(marker, JSON.stringify({ ...old, ownerPid }));
    if (process.platform === 'win32') {
      expect(await runMigrationEngineerWorkflow(interruptedInput, await runtimeAt(root))).toMatchObject({ status: 'RECOVERY_REQUIRED' });
      expect((await stat(join(lease, 'writer-unconfirmed'))).isFile()).toBe(true);
      expect(await readFile(join(input.worktreePath, 'app.mjs'), 'utf8')).toContain('half-written');
    }
    const resume = { ...interruptedInput, executor: recovered.options.executor,
      confirmWriterTreeStopped: async (owner: number, child: number) => owner === ownerPid && child === childPid,
      installer: async () => { throw stop; } };
    expect(await runMigrationEngineerWorkflow(resume, await runtimeAt(root)))
      .toMatchObject({ status: 'REPAIRED', attempts: 1, recoveredRegressionAttempts: [1] });
    expect(JSON.parse(await readFile(marker, 'utf8')) as unknown).toMatchObject({ generation: 1, recovery: 'REGRESSION_ROLLED_BACK' });
    expect(await runMigrationEngineerWorkflow(resume, await runtimeAt(root)))
      .toMatchObject({ status: 'REPAIRED', attempts: 1, recoveredRegressionAttempts: [1] });
    expect(recovered.prompts).toHaveLength(1);
  }, 90_000);

  it('does not recover a persisted RECOVERY_REQUIRED checkpoint when exit or audit evidence forbids replay', async () => {
    const input = await fixture(root, true);
    const runtime = await runtimeAt(root);
    const dead = async () => Number((await runCommand(process.execPath, ['-p', 'process.pid'], { cwd: root })).stdout.trim());
    const ownerPid = await dead();
    const childPid = await dead();
    const interrupted: TirionExecutor = async (_command, _args, options) => {
      await options.onSpawn?.(childPid);
      await fix(input, '// mutated after exit');
      return { ...ok, exitCode: 75, safeToReplay: true as const };
    };
    const thread = sha256(JSON.stringify([input.candidate.idempotencyKey, input.baseRef, await realpath(input.worktreePath)]));
    const marker = join(root, 'omega', 'checkpoints', `nightshift-engineer-${thread}-regression-1.started`);
    const base = { ...input, verifyRecoveryArchive: async () => undefined };
    expect(await runMigrationEngineerWorkflow({ ...base, executor: interrupted }, runtime))
      .toMatchObject({ status: 'RECOVERY_REQUIRED', attempts: 1 });
    const old = JSON.parse(await readFile(marker, 'utf8')) as Record<string, unknown>;
    await writeFile(marker, JSON.stringify({ ...old, ownerPid }));
    const confirm = vi.fn(async () => true);
    const replay = vi.fn<TirionExecutor>(async () => ok);
    expect(await runMigrationEngineerWorkflow({ ...base, executor: replay, confirmWriterTreeStopped: confirm }, await runtimeAt(root)))
      .toMatchObject({ status: 'RECOVERY_REQUIRED', attempts: 1 });
    expect(confirm).not.toHaveBeenCalled();
    expect(replay).not.toHaveBeenCalled();
  }, 90_000);

  it.each([false, true])('retries two temporary transport failures within one semantic attempt (structured=%s)', async structured => {
    const input = await fixture(root, true);
    const runtime = await runtimeAt(root);
    const fake = executor(input, () => fix(input, '// fixed'));
    const waits: number[] = [];
    let calls = 0;
    const retrying: TirionExecutor = async (...args) => ++calls <= 2
      ? { ...ok, exitCode: structured ? 1 : 75, safeToReplay: true,
        stdout: structured ? JSON.stringify({ schema_version: 1, exit_code: 1, exit_classification: 'connection_lost' }) : '' }
      : fake.options.executor(...args);
    const result = await runMigrationEngineerWorkflow({ ...fake.options, executor: retrying,
      transportSleep: async ms => { waits.push(ms); } }, runtime);
    expect(result).toMatchObject({ status: 'REPAIRED', attempts: 1 });
    expect(calls).toBe(3);
    expect(waits).toEqual([5000, 15000]);
  }, 60_000);

  it.each([
    { exitCode: 2, stdout: '', forbidden: false, calls: 1, status: 'SETUP_FAILED' },
    { exitCode: 75, stdout: JSON.stringify({ schema_version: 1, exit_code: 75, exit_classification: 'permission_fail' }),
      forbidden: false, calls: 1, status: 'SETUP_FAILED' },
    { exitCode: 75, forbidden: false, calls: 3, status: 'SETUP_FAILED' },
    { exitCode: 75, forbidden: true, calls: 1, status: 'CHEAT_ABORT' },
  ])('stops transport failures safely: $status ($calls calls)', async ({ exitCode, stdout, forbidden, calls, status }) => {
    const input = await fixture(root, true);
    const runtime = await runtimeAt(root);
    const run: TirionExecutor = vi.fn(async () => {
      if (forbidden) await writeFile(join(input.worktreePath, '.npmrc'), 'ignore-scripts=false');
      return { ...ok, exitCode, stdout: stdout ?? '', safeToReplay: true as const };
    });
    const transportSleep = vi.fn(async () => undefined);
    expect(await runMigrationEngineerWorkflow({ ...input, executor: run, transportSleep }, runtime))
      .toMatchObject({ status, attempts: 1 });
    expect(run).toHaveBeenCalledTimes(calls);
    expect(transportSleep).toHaveBeenCalledTimes(calls - 1);
  }, 60_000);

  it('does not replay a transient invocation that changed installed dependencies', async () => {
    const input = await fixture(root, true);
    const executor: TirionExecutor = vi.fn(async () => {
      const dependencies = join(input.worktreePath, 'node_modules');
      await mkdir(dependencies, { recursive: true });
      await writeFile(join(dependencies, 'changed.js'), '// changed execution input');
      return { ...ok, exitCode: 75, safeToReplay: true as const };
    });
    const transportSleep = vi.fn(async () => undefined);
    expect(await runMigrationEngineerWorkflow({ ...input, executor, transportSleep }, await runtimeAt(root)))
      .toMatchObject({ status: 'RECOVERY_REQUIRED', attempts: 1 });
    expect(executor).toHaveBeenCalledOnce();
    expect(transportSleep).not.toHaveBeenCalled();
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
  const env = { ...process.env, GITHUB_TOKEN: secret, SONAR_TOKEN: secret, NIGHTSHIFT_LLM_API_KEY: secret,
    CUSTOM_SECRET: secret, TIRION_HOME: 'fixture-home' };
  const literal = 'literal && echo must-not-run';
  const child = `
    const fs = require('node:fs');
    console.log(JSON.stringify({ input: fs.readFileSync(0, 'utf8'), argument: process.argv[1], home: process.env.TIRION_HOME,
      credential: process.env.GITHUB_TOKEN ?? process.env.SONAR_TOKEN ?? process.env.NIGHTSHIFT_LLM_API_KEY ?? process.env.CUSTOM_SECRET }));
  `;
  const adapter: TirionExecutor = async (command, args, options) => {
    expect(command).toBe('tirion');
    expect(args).toEqual(['--mode', 'build', '--access', 'workspace', '--prompt', '-', '--format', 'result-json',
      '--ephemeral', '--prompt-permission-mode', 'fail-on-ask', '--timeout', '610']);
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
