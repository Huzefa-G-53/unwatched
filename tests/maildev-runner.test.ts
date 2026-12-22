import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { detectTestRunner } from '../src/agents/analyst-context.js';
import { probeCommand } from '../src/agents/probe-worktree.js';
import type { TargetRepoConfig } from '../src/contracts/schemas.js';
import { mochaProbePassed, mochaProbeProgram, stableMochaProbeOutput } from '../src/engine/mocha-probe.js';
import { parseTestCommand, runStageCommand } from '../src/engine/stage-command.js';
import { baselineExecutionIncomplete, readStageAOutput, readUpgradeEvidence, runStageA, runStageC } from '../src/engine/stage-runner.js';
import type { BaselineExperiment } from '../src/engine/stage-runner.js';
import { extractExecutedTestCount } from '../src/engine/test-count.js';

const maildevScript = 'nyc _mocha --exit --timeout 5000';
const maildevCommand = 'npm test -- --exclude test/cli.test.js --invert --grep rules';
const probePath = '.nightshift/probes/maildev.probe.test.cjs';
const names = ['preserves mail settings'];
let cwd: string;

beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'nightshift-maildev-')); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

async function put(file: string, text: string): Promise<void> {
  const destination = join(cwd, file);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, text);
}

async function manifest(test: string, devDependencies = { jest: '^29.7.0', mocha: '^9.2.2', nyc: '^17.0.0' }) {
  await put('package.json', JSON.stringify({ name: 'maildev-fixture', version: '1.0.0', scripts: { test }, devDependencies }));
}

function repo(testCommand = 'npm test'): TargetRepoConfig {
  return { id: 'maildev', name: 'MailDev fixture', repoUrl: 'https://example.invalid/maildev', localPath: cwd,
    baseBranch: 'main', testCommand, sonarProjectKey: 'maildev-fixture', maxOpenPrs: 1 };
}

it('detects Mocha in the real MailDev script even when Jest, Mocha and NYC are declared', async () => {
  await manifest(maildevScript);
  await expect(detectTestRunner(cwd, { testCommand: 'npm test' })).resolves.toBe('mocha');
  await expect(detectTestRunner(cwd, { testCommand: 'npm run test' })).resolves.toBe('mocha');
  await expect(detectTestRunner(cwd, { testCommand: maildevCommand })).resolves.toBe('mocha');
  await expect(detectTestRunner(cwd, { trackedFiles: new Set() })).resolves.toBe('unknown');
});

it.each([
  ['mocha test/mail.js', 'mocha'], ['_mocha --exit', 'mocha'], ['npx --no-install mocha', 'mocha'],
  ['npm exec -- _mocha', 'mocha'], ['nyc --silent -- _mocha', 'mocha'], ['nyc --reporter text _mocha', 'mocha'],
  ['node ./node_modules/mocha/bin/mocha --exit', 'mocha'], ['.\\node_modules\\.bin\\mocha.cmd', 'mocha'],
  ['npx -- jest', 'jest'], ['npm exec -- vitest run', 'vitest'], ['node --test test.mjs', 'node-test'],
])('detects configured direct commands and wrappers: %s', async (testCommand, expected) => {
  await manifest('jest && vitest');
  await expect(detectTestRunner(cwd, { testCommand })).resolves.toBe(expected);
});

it('does not guess between different script runners or multiple declarations', async () => {
  await manifest('nyc _mocha && jest');
  await expect(detectTestRunner(cwd)).resolves.toBe('unknown');
  await manifest('node custom-harness.cjs');
  await expect(detectTestRunner(cwd)).resolves.toBe('unknown');
  await put('package.json', JSON.stringify({ scripts: { test: 'unknown-wrapper mocha' }, devDependencies: { mocha: '9.2.2' } }));
  await expect(detectTestRunner(cwd)).resolves.toBe('unknown');
  await put('package.json', JSON.stringify({ devDependencies: { mocha: '9.2.2' } }));
  await expect(detectTestRunner(cwd)).resolves.toBe('mocha');
  await expect(detectTestRunner(cwd, { testCommand: 'unknown-wrapper mocha' })).resolves.toBe('unknown');
  await manifest('mocha --grep "all || nothing"');
  await expect(detectTestRunner(cwd)).resolves.toBe('mocha');
});

it('uses the configured npm script and rejects unsupported package launchers', async () => {
  await put('package.json', JSON.stringify({ scripts: { test: 'jest', 'test:ci': 'nyc _mocha', custom: 'unknown-wrapper mocha' } }));
  await expect(detectTestRunner(cwd, { testCommand: 'npm run test:ci -- --timeout 5000' })).resolves.toBe('mocha');
  await expect(detectTestRunner(cwd, { testCommand: 'npm run custom' })).resolves.toBe('unknown');
  await expect(detectTestRunner(cwd, { testCommand: 'npm run test:ci --workspace=app' })).resolves.toBe('unknown');
  for (const command of ['npx unsupported-runner', 'npm exec --package=mocha -- mocha', 'npm exec -- unsupported-runner',
    'npm x unsupported-runner', 'npm exe unsupported-runner', 'npm --yes exec unsupported-runner']) {
    await expect(runStageCommand(cwd, parseTestCommand(command))).rejects.toThrow('require a supported local test runner');
  }
});

it.each(['mocha', '_mocha', 'npx --no-install mocha', 'npm exec -- mocha', './node_modules/.bin/mocha'])('runs %s through a local entry, not a shell shim or package fetch', async (command) => {
  const entry = command === '_mocha' ? '_mocha' : 'mocha';
  await put(`node_modules/mocha/bin/${entry}`, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const result = await runStageCommand(cwd, parseTestCommand(`${command} --grep "two words"`));
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(['--grep', 'two words']);
});

it('passes a local Mocha entry to a directly configured NYC wrapper without dropping either set of flags', async () => {
  await put('node_modules/nyc/bin/nyc.js', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  await put('node_modules/mocha/bin/_mocha', '');
  const result = await runStageCommand(cwd, parseTestCommand(`nyc --reporter text -- ${maildevScript.slice('nyc '.length)}`));
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(['--reporter', 'text', '--', process.execPath, 'node_modules/mocha/bin/_mocha', '--exit', '--timeout', '5000']);
});

it('reports missing executables and requires the installed Mocha API for an isolated probe', async () => {
  await manifest(maildevScript);
  await expect(probeCommand(cwd, 'mocha', probePath)).rejects.toMatchObject({ code: 'PROBE_SETUP' });
  const baseline = await runStageA(cwd, repo('npx --no-install mocha'));
  expect(baseline.result.classification).toBe('BASELINE_FAIL');
  expect(baselineExecutionIncomplete(baseline)).toBe(true);
  await put('node_modules/mocha/index.js', '');
  await expect(probeCommand(cwd, 'mocha', probePath)).resolves.toEqual([
    process.execPath, '-e', mochaProbeProgram, 'node_modules/mocha/index.js', probePath,
  ]);
});

const completion = '\n[nightshift:mocha-complete]\n';
function report(passed: string[], pending: string[] = [], file = probePath, duration = 15): string {
  const row = (title: string) => ({ title, fullTitle: `fixtures ${title}`, file: join(cwd, file), duration, speed: 'fast', err: {} });
  return `fixture log\n${JSON.stringify({ stats: { tests: passed.length + pending.length, passes: passed.length, pending: pending.length, failures: 0, duration },
    tests: [...passed, ...pending].map(row), passes: passed.map(row), pending: pending.map(row), failures: [] }, null, 2)}${completion}`;
}

it('only accepts named Mocha cases passed in the locked probe file and removes reporter timing noise', () => {
  expect(mochaProbePassed(report(names), cwd, probePath, names)).toBe(true);
  expect(mochaProbePassed(report(names), cwd, probePath, ['fixtures preserves mail settings'])).toBe(true);
  expect(mochaProbePassed(report(['unrelated case']), cwd, probePath, names)).toBe(false);
  expect(mochaProbePassed(report([], names), cwd, probePath, names)).toBe(false);
  expect(mochaProbePassed(report([]), cwd, probePath, names)).toBe(false);
  expect(mochaProbePassed(report(names, [], 'test/suite.js'), cwd, probePath, names)).toBe(false);
  expect(mochaProbePassed('1 passing (3ms)', cwd, probePath, names)).toBe(false);
  expect(mochaProbePassed(report(names).replace(completion, ''), cwd, probePath, names)).toBe(false);
  const stable = stableMochaProbeOutput(report(names), cwd);
  expect(stable).toBe(stableMochaProbeOutput(report(names, [], probePath, 20), cwd));
  expect(stable).toContain('fixture log');
  expect(stable).toContain(`"file": "${probePath}"`);
  expect(stable).not.toBe(stableMochaProbeOutput(report(['unrelated case']), cwd));
});

async function expectUnobservedCases(target: TargetRepoConfig, baseline: BaselineExperiment) {
  const original = await runStageA(cwd, target, baseline.probeCommandArgs, names);
  expect(original.result).toMatchObject({ classification: 'BASELINE_FAIL', existingTestsPassed: true, probeTestsPassed: false });
  const repaired = await runStageC(cwd, target, baseline);
  expect(repaired).toMatchObject({ classification: 'RUNTIME_CRASH', existingTestsPassed: true, probeTestsPassed: false });
  expect(readUpgradeEvidence(repaired)).toMatchObject({ executionIncomplete: true, diagnostics: { category: 'EXECUTION_INCOMPLETE' } });
}

it('Stage A and Stage C reject successful processes that ran different, skipped, or no Mocha cases', async () => {
  await manifest(maildevScript);
  await put('suite.cjs', 'console.log("1 passing (15ms)");');
  const target = repo(`"${process.execPath}" suite.cjs`);
  const entry = 'node_modules/mocha/index.js';
  const output = (stdout: string, completed = true, load = true) => put(entry, `module.exports = class {
    suite = new (require('node:events').EventEmitter)();
    addFile(file) { this.file = file; }
    async loadFilesAsync() { if (${load}) this.suite.emit('post-require', require(this.file), this.file); }
    run(done) { process.stdout.write(${JSON.stringify(stdout)}); if (${completed}) done(0); } };`);
  await put(probePath, 'module.exports = true;');
  const reporter = (stdout: string) => stdout.replace(completion, '');
  await output(reporter(report(names)));
  const argv = await probeCommand(cwd, 'mocha', probePath);
  const stageA = await runStageA(cwd, target, argv, names);
  expect(stageA.result).toMatchObject({ classification: 'BASELINE_PASS', probeTestsPassed: true });
  await output(reporter(report(names, [], probePath, 35)));
  await expect(runStageC(cwd, target, stageA)).resolves.toMatchObject({ classification: 'CLEAN_UPGRADE', probeTestsPassed: true });
  for (const stdout of [report(['unrelated case']), report([], names), report([]), report(names, [], 'test/suite.js')]) {
    await output(reporter(stdout));
    await expectUnobservedCases(target, stageA);
  }
  await output(report(names), false); // Forged report and nonce-free completion marker.
  await expectUnobservedCases(target, stageA);
  await output('', false); // No report or completion callback.
  await expectUnobservedCases(target, stageA);
  await output('', false, false); // The launcher never loaded the locked file.
  await expectUnobservedCases(target, stageA);
});

const nativeModules = process.env.NIGHTSHIFT_TEST_MAILDEV_MODULES;
it.runIf(!!nativeModules)('runs the actual NYC _mocha script and isolated probes with preinstalled Mocha', async () => {
  if (!nativeModules) throw new Error('Point NIGHTSHIFT_TEST_MAILDEV_MODULES at an existing MailDev node_modules');
  await cp(nativeModules, join(cwd, 'node_modules'), { recursive: true, dereference: true });
  await manifest(maildevScript);
  await put('.mocharc.json', JSON.stringify({ spec: ['test/suite.cjs'] }));
  await put('test/suite.cjs', 'it("existing case", () => {}); it("ignored rules", () => { throw new Error("must be filtered"); });');
  await put(probePath, `process.on('exit', () => console.log('ordinary shutdown log')); describe('fixture', () => it('${names[0]}', () => {}));`);
  const argv = await probeCommand(cwd, 'mocha', probePath);
  const target = repo(maildevCommand);
  const baseline = await runStageA(cwd, target, argv, names);
  expect(baseline.result, baseline.normalizedOutput).toMatchObject({ classification: 'BASELINE_PASS', probeTestsPassed: true });
  const evidence = readStageAOutput(baseline, cwd, (text) => text);
  expect(evidence?.suiteStdout).toContain(`${maildevScript} --exclude test/cli.test.js --invert --grep rules`);
  expect(extractExecutedTestCount(evidence?.suiteStdout ?? '')).toBe(1);
  expect(evidence?.probeStdout).not.toContain('existing case');
  expect(evidence?.probeStdout).toContain('ordinary shutdown log');
  await expect(runStageC(cwd, target, baseline)).resolves.toMatchObject({ classification: 'CLEAN_UPGRADE', probeTestsPassed: true });
  const fakeReport = `process.stdout.write(${JSON.stringify(report(names))}); process.exit(0);`;
  for (const code of ["it('some other case', () => {});", `it.skip('${names[0]}', () => {});`, '// No tests', fakeReport, 'process.exit(0);']) {
    await put(probePath, code);
    await expectUnobservedCases(target, baseline);
  }
  await put(probePath, `it('${names[0]}', () => require('node:assert').strictEqual(41, 42));`);
  await expect(runStageC(cwd, target, baseline)).resolves.toMatchObject({ classification: 'BEHAVIORAL_REGRESSION', probeTestsPassed: false });
}, 240_000);
