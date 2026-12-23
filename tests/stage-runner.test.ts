import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mochaSpecOutput } from './fixtures/mocha-suite-output.js';
import { parseStageExperimentResult } from '../src/contracts/schemas.js';
import type { TargetRepoConfig, UpgradeCandidate } from '../src/contracts/schemas.js';
import { normalizeSuiteTiming } from '../src/engine/normalizer.js';
import { applyRawUpgrade, parseTestCommand, readUpgradeEvidence, runStageA, runStageB, runStageC } from '../src/engine/stage-runner.js';

const repo: TargetRepoConfig = {
  id: 'fixture', name: 'Fixture', repoUrl: 'https://example.invalid/fixture', localPath: '.', baseBranch: 'main',
  testCommand: `"${process.execPath}" suite.mjs`, sonarProjectKey: 'fixture', maxOpenPrs: 1,
};
const candidate: UpgradeCandidate = {
  idempotencyKey: 'fixture-widget-2', repoId: 'fixture', packageName: 'widget', currentVersion: '1.0.0',
  targetVersion: '2.0.0', semverDiff: 'major', advisoryCount: 0, priorityScore: 3,
};
const probe = [process.execPath, 'probe.mjs'] as const;
const success = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
const install = async () => success;
const suite = `if (process.env.SONAR_TOKEN) process.exit(9); console.log('existing suite passed');`;
const probeScript = `import { readFileSync } from 'node:fs';
const mode = readFileSync('behavior.txt', 'utf8');
if (mode === 'fail') { console.error('Assertion failed: changed total'); process.exit(1); }
if (mode === 'compile') { console.error('error TS2304: Cannot find name'); process.exit(2); }
if (mode === 'crash') { console.error('Error [ERR_MODULE_NOT_FOUND]: Cannot find package'); process.exit(1); }
console.log('total:', mode, new Date().toISOString());
`;

it('parses quoted argv without interpreting Windows paths, literal arguments or shell operators', () => {
  expect(parseTestCommand('"C:\\Program Files\\node.exe" "a b.js" \'x|y\' ""')).toEqual(['C:\\Program Files\\node.exe', 'a b.js', 'x|y', '']);
  for (const command of ['npm test && echo no', 'npm test | node', 'npm test > out', 'node "unterminated', ' ', 'node\nscript']) {
    expect(() => parseTestCommand(command)).toThrow();
  }
});

describe('offline stage experiments', () => {
  let cwd: string;
  const manifest = (build?: string) => ({ name: 'fixture', dependencies: { other: '^3.0.0' },
    devDependencies: { widget: '^1.0.0' }, ...(build ? { scripts: { build } } : {}) });
  const writeManifest = (build?: string) => writeFile(join(cwd, 'package.json'), JSON.stringify(manifest(build), null, 2));
  const mode = (value: string) => writeFile(join(cwd, 'behavior.txt'), value);

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'stage fixture '));
    await Promise.all([writeManifest(), writeFile(join(cwd, 'suite.mjs'), suite), writeFile(join(cwd, 'probe.mjs'), probeScript), mode('42')]);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(cwd, { recursive: true, maxRetries: 3, retryDelay: 100 });
  });

  it('runs baseline -> raw -> repaired and compares normalized output against Stage A', async () => {
    vi.stubEnv('SONAR_TOKEN', 'synthetic');
    const baseline = await runStageA(cwd, repo, probe);
    expect(baseline.result).toMatchObject({ stage: 'ORIGINAL', classification: 'BASELINE_PASS', existingTestsPassed: true, probeTestsPassed: true });
    expect(baseline.normalizedOutput).toContain('total: 42 <TIMESTAMP>');
    await mode('43');
    const raw = await runStageB(cwd, repo, candidate, baseline, probe, install);
    expect(raw).toMatchObject({ stage: 'RAW_UPGRADE', classification: 'BEHAVIORAL_REGRESSION', existingTestsPassed: true, probeTestsPassed: true });
    expect(raw.normalizedDiffSummary).toContain('+ total: 43 <TIMESTAMP>');
    await mode('42');
    const repaired = await runStageC(cwd, repo, baseline);
    expect(parseStageExperimentResult(repaired)).toMatchObject({ stage: 'REPAIRED_UPGRADE', classification: 'CLEAN_UPGRADE' });
    expect(JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'))).toEqual({ ...manifest(), devDependencies: { widget: '2.0.0' } });
    expect(await readFile(join(cwd, 'suite.mjs'), 'utf8')).toBe(suite);
    expect(await readFile(join(cwd, 'probe.mjs'), 'utf8')).toBe(probeScript);
  }, 20_000);

  it('compares ordinary Mocha reporter timing separately in Stage B and Stage C', async () => {
    const output = (elapsed: number, application = 42, coverage = '90') => writeFile(join(cwd, 'suite.mjs'),
      `process.stdout.write(${JSON.stringify(mochaSpecOutput(elapsed, elapsed > 31 ? elapsed - 5 : null, application, coverage))})`);
    await output(31);
    const baseline = await runStageA(cwd, repo);
    expect(baseline.result).toMatchObject({ classification: 'BASELINE_PASS', probeTestsPassed: false });
    await output(37);
    const noise = await runStageB(cwd, repo, candidate, baseline, undefined, install);
    expect(noise).toMatchObject({ classification: 'CLEAN_UPGRADE', existingTestsPassed: true });
    expect(readUpgradeEvidence(noise)?.diagnostics).toMatchObject({ category: 'RUNNER_NOISE', suiteOutput: 'runner-noise' });
    await output(44);
    const restored = JSON.parse(JSON.stringify(baseline)) as typeof baseline;
    const repaired = await runStageC(cwd, repo, restored);
    expect(repaired).toMatchObject({ classification: 'CLEAN_UPGRADE', existingTestsPassed: true });
    expect(readUpgradeEvidence(repaired)?.diagnostics).toMatchObject({ suiteOutput: 'runner-noise' });
    await output(44, 43);
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    await output(44, 42, '80');
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
  }, 30_000);

  it('preserves Mocha names, skips, assertions, coverage and warnings across timing noise', async () => {
    const body = mochaSpecOutput(95, 75);
    const pending = body.replace('  2 passing (95ms)', '  2 passing (95ms)\n  1 pending');
    const failed = body.replace('  2 passing (95ms)', '  2 passing (95ms)\n  1 failing\n\n  AssertionError: expected 42, got 43');
    const warnings = `${body}warn: deprecation\nprocess exit code 13\n`;
    const changed = (before: string) => writeFile(join(cwd, 'suite.mjs'), `process.stdout.write(${JSON.stringify(before)})`);
    await changed(body);
    const baseline = await runStageA(cwd, repo);
    await changed(warnings);
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    for (const observed of [pending, failed]) {
      await changed(observed);
      expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    }
    await changed(body.replace('it responds', 'it responds differently').replace(' 2 passing (95ms)', ' 2 passing (120ms)'));
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    await changed(body.replaceAll('limit 42 at 40ms', 'limit 43 at 40ms'));
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    await changed(body.replace('      90 |', '      80 |'));
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    await changed(body.replace('(95ms)', '(120ms)').replace('(75ms)', '(92ms)'));
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'CLEAN_UPGRADE' });
    await writeFile(join(cwd, 'suite.mjs'), `process.stderr.write('warning: port 54321'); process.stdout.write(${JSON.stringify(body)})`);
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    await writeFile(join(cwd, 'suite.mjs'), `process.stdout.write(${JSON.stringify(body.replace(' 2 passing', ' 1 passing'))})`);
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
  }, 30_000);

  it('ignores only the PID in Node warning headers when both suites pass', async () => {
    const warning = (pid: number) => `(node:${pid}) [DEP0060] DeprecationWarning: existing API warning\n` +
      '(Use `node --trace-deprecation ...` to show where the warning was created)\n';
    const output = (elapsed: number, stderr: string, exitCode = 0) => writeFile(join(cwd, 'suite.mjs'),
      `process.stdout.write(${JSON.stringify(mochaSpecOutput(elapsed, null))}); process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`);
    await output(31, warning(1234));
    const baseline = await runStageA(cwd, repo);
    await output(37, warning(5678));
    const noise = await runStageB(cwd, repo, candidate, baseline, undefined, install);
    expect(noise).toMatchObject({ classification: 'CLEAN_UPGRADE' });
    expect(readUpgradeEvidence(noise)?.diagnostics).toMatchObject({ suiteOutput: 'runner-noise' });
    for (const stderr of [
      warning(5678).replace('API warning', 'different warning'),
      warning(5678).replace('--trace-deprecation', '--trace-warnings'),
      warning(5678).replace('node:5678', 'node:<PID>'),
      warning(5678).replace('DEP0060', 'DEP0061'),
      warning(5678).replace('existing API warning', 'existing API warning (pid 5678)'),
      '',
    ]) {
      await output(37, stderr);
      expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    }
    await output(37, warning(5678) + 'Assertion failed: changed total\n', 1);
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'BEHAVIORAL_REGRESSION', existingTestsPassed: false });

    const legacyStable = createHash('sha256').update(JSON.stringify([normalizeSuiteTiming(mochaSpecOutput(31, null)), warning(1234)])).digest('hex');
    const legacy = { ...baseline, suiteComparison: { exact: baseline.suiteComparison!.exact, stable: legacyStable } };
    await output(37, warning(1234));
    const oldClockNoise = await runStageC(cwd, repo, legacy);
    expect(readUpgradeEvidence(oldClockNoise)?.diagnostics).toMatchObject({ suiteOutput: 'runner-noise' });
    await output(37, warning(5678));
    expect(await runStageC(cwd, repo, legacy)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
    const restored = JSON.parse(JSON.stringify(baseline)) as typeof baseline;
    expect(readUpgradeEvidence(await runStageC(cwd, repo, restored))?.diagnostics)
      .toMatchObject({ category: 'RUNNER_NOISE', suiteOutput: 'runner-noise' });
  }, 30_000);

  it('normalizes PIDs on all Node warning lines while keeping other stderr verbatim', async () => {
    const multiWarning = (pid: number) =>
      `(node:${pid}) [DEP0060] DeprecationWarning: The \`util._extend\` API is deprecated.\n` +
      '(Use `node --trace-deprecation ...` to show where the warning was created)\n' +
      `(node:${pid}) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections insecure.\n` +
      `(node:${pid}) ExperimentalWarning: CommonJS module loading ES module.\n`;
    const output = (stderr: string) => writeFile(join(cwd, 'suite.mjs'),
      `process.stdout.write(${JSON.stringify(mochaSpecOutput(31, null))}); process.stderr.write(${JSON.stringify(stderr)});`);

    await output(multiWarning(5368));
    const multiBaseline = await runStageA(cwd, repo);
    await output(multiWarning(1648));
    expect(readUpgradeEvidence(await runStageC(cwd, repo, multiBaseline))?.diagnostics)
      .toMatchObject({ category: 'RUNNER_NOISE', suiteOutput: 'runner-noise' });

    await output(`${multiWarning(1234)}worker record unchanged\n`);
    const withUnchangedStderr = await runStageA(cwd, repo);
    await output(`${multiWarning(5678)}worker record unchanged\n`);
    expect(readUpgradeEvidence(await runStageC(cwd, repo, withUnchangedStderr))?.diagnostics)
      .toMatchObject({ category: 'RUNNER_NOISE', suiteOutput: 'runner-noise' });

    await output(`${multiWarning(5678)}worker record changed\n`);
    expect(await runStageC(cwd, repo, withUnchangedStderr)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });

    await output(`worker report 1234:\n${multiWarning(1234)}`);
    const withChangingPrefix = await runStageA(cwd, repo);
    await output(`worker report 5678:\n${multiWarning(5678)}`);
    expect(await runStageC(cwd, repo, withChangingPrefix)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
  }, 30_000);

  it('normalizes nyc text-summary numbers after a passing Mocha footer without normalizing other text', async () => {
    const mochaWithSummary = (elapsed: number, statements: string, extra = '') => [
      '  mail suite',
      '    ✓ handles smtp',
      '    ✓ relays message (52ms)',
      '',
      `  2 passing (${elapsed}ms)`,
      '',
      '=============================== Coverage summary ===============================',
      `Statements   : ${statements}`,
      'Branches     : 44.21% ( 478/1081 )',
      'Functions    : 54.97% ( 127/231 )',
      'Lines        : 58.33% ( 948/1625 )',
      '================================================================================',
      extra,
    ].join('\n');
    const writeSuite = (stdout: string) => writeFile(join(cwd, 'suite.mjs'), `process.stdout.write(${JSON.stringify(stdout)});`);

    await writeSuite(mochaWithSummary(85, '57.86% ( 964/1666 )'));
    const baseline = await runStageA(cwd, repo);
    await writeSuite(mochaWithSummary(98, '58.04% ( 967/1666 )'));
    expect(readUpgradeEvidence(await runStageC(cwd, repo, baseline))?.diagnostics)
      .toMatchObject({ category: 'RUNNER_NOISE', suiteOutput: 'runner-noise' });

    await writeSuite(mochaWithSummary(98, '58.04% ( 967/1666 )', 'unexpected trailing output\n'));
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT' });
  }, 30_000);

  it('separates validated TAP timing from unexplained passing-suite output', async () => {
    const tap = (timing: number, total: number) => `TAP version 13\n# total: ${total}\nok 1 - fixture\n1..1\n# tests 1\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms ${timing}`;
    const output = (timing: number, total: number) => writeFile(join(cwd, 'suite.mjs'), `console.log(${JSON.stringify(tap(timing, total))})`);
    await output(1, 42);
    const baseline = await runStageA(cwd, repo);
    await output(2, 42);
    const noise = await runStageB(cwd, repo, candidate, baseline, undefined, install);
    expect(noise).toMatchObject({ classification: 'CLEAN_UPGRADE', existingTestsPassed: true, probeTestsPassed: false });
    expect(readUpgradeEvidence(noise)?.diagnostics).toMatchObject({ category: 'RUNNER_NOISE', suiteCount: 1, probe: 'not-run' });
    await output(2, 43);
    const ambiguous = await runStageC(cwd, repo, baseline);
    expect(ambiguous).toMatchObject({ classification: 'UNEXPLAINED_SUITE_OUTPUT', existingTestsPassed: true, probeTestsPassed: false });
    expect(readUpgradeEvidence(ambiguous)?.diagnostics).toMatchObject({ category: 'UNEXPLAINED_SUITE_OUTPUT', suiteOutput: 'changed' });
  }, 20_000);

  it.each([
    ['42', 'CLEAN_UPGRADE', true],
    ['fail', 'BEHAVIORAL_REGRESSION', false],
    ['compile', 'COMPILE_FAIL', false],
    ['crash', 'RUNTIME_CRASH', false],
  ])('classifies probe fixture %s as %s', async (value, classification, probeTestsPassed) => {
    const baseline = await runStageA(cwd, repo, probe);
    await mode(value);
    const changed = await runStageB(cwd, repo, candidate, baseline, probe, install);
    expect(changed).toMatchObject({ classification, existingTestsPassed: true, probeTestsPassed });
  }, 20_000);

  it.each([
    ['note\r\n\r\n\tSyntaxError: fixture', 'COMPILE_FAIL'],
    ['note\n  \tReferenceError: fixture', 'RUNTIME_CRASH'],
    ['assertion mentioned SyntaxError: fixture', 'BEHAVIORAL_REGRESSION'],
  ])('preserves line-start diagnostic classification for %j', async (message, classification) => {
    const baseline = await runStageA(cwd, repo);
    await writeFile(join(cwd, 'suite.mjs'), `console.error(${JSON.stringify(message)}); process.exit(1);`);
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification });
  }, 20_000);

  it('classifies nonzero and thrown installers before any build or tests run', async () => {
    const baseline = await runStageA(cwd, repo);
    const failed = async () => ({ ...success, exitCode: 1 });
    const rejected = async () => { throw new Error('Synthetic install failure'); };
    for (const installer of [failed, rejected]) {
      expect(await runStageB(cwd, repo, candidate, baseline, undefined, installer)).toMatchObject({
        classification: 'INSTALL_FAIL', existingTestsPassed: false, probeTestsPassed: false,
      });
    }
  });

  it('runs a configured npm build and stops on its failure', async () => {
    await writeManifest('node build.mjs');
    await writeFile(join(cwd, 'build.mjs'), 'process.exit(4);');
    const baseline = await runStageA(cwd, repo);
    expect(await runStageB(cwd, repo, candidate, baseline, undefined, install)).toMatchObject({ classification: 'COMPILE_FAIL', existingTestsPassed: false });
    await writeFile(join(cwd, 'build.mjs'), 'console.log("build passed");');
    expect(await runStageC(cwd, repo, baseline)).toMatchObject({ classification: 'CLEAN_UPGRADE' });
  }, 20_000);

  it('blocks progression from a failing baseline or with a changed probe', async () => {
    await mode('fail');
    const failed = await runStageA(cwd, repo, probe);
    expect(failed.result.classification).toBe('BASELINE_FAIL');
    await expect(runStageB(cwd, repo, candidate, failed, probe, install)).rejects.toThrow('passing Stage A baseline');
    await mode('42');
    const passed = await runStageA(cwd, repo, probe);
    await expect(runStageC(cwd, repo, passed, [process.execPath, 'different.mjs'])).rejects.toThrow('same test and probe commands');
  });

  it('rejects missing and linked dependencies without invoking the installer', async () => {
    const installer = vi.fn(install);
    await expect(applyRawUpgrade(cwd, { ...candidate, packageName: 'absent' }, installer)).rejects.toThrow('appear once');
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ dependencies: { widget: 'file:../widget' } }));
    await expect(applyRawUpgrade(cwd, candidate, installer)).rejects.toThrow('local dependency links');
    expect(installer).not.toHaveBeenCalled();
  });
});
