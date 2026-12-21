import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractExecutedTestCount, inspectDiffForCheats, runAntiCheatGate, verifyTargetDependencyInstalled } from '../src/engine/anti-cheat.js';
import { createLockedProbeManifest } from '../src/engine/probe-lock.js';
import { runCommand } from '../src/engine/process-runner.js';

function patch(path: string, ...lines: string[]): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, '@@ -7 +8 @@', ...lines, ''].join('\n');
}

describe('diff inspection', () => {
  it.each([
    'describe.skip (', 'it.only(', 'xit(', 'xtest(', 'xdescribe(', 'test.todo(', 'it.todo(', 'test.skip.each(', 'test.skipIf(',
    'test.concurrent.only(', 'test("sample", { skip: true }, check);', 'it("sample", { only: true }, check);',
  ])('flags test suppression %s', (text) => {
    const report = inspectDiffForCheats(patch('tests/fixture.ts', `+${text}`), {});
    expect(report.violations).toMatchObject([{ code: 'TEST_SUPPRESSION_ADDED', filePath: 'tests/fixture.ts', lineNumber: 8, snippet: text }]);
  });

  it.each(['@ts-ignore', '@ts-expect-error', '@ts-nocheck', 'eslint-disable', 'biome-ignore'])('flags lint or type suppression %s', (text) => {
    const report = inspectDiffForCheats(patch('src/fixture.ts', `+// ${text}`), {});
    expect(report.violations).toMatchObject([{ code: 'LINT_OR_TYPE_SUPPRESSION_ADDED', lineNumber: 8 }]);
  });

  it('ignores removed suppressions, context lines, filenames, and test methods in ordinary app code', () => {
    const diff = patch('src/NOSONAR.ts', '-// @ts-ignore', ' // eslint-disable', '+items.skip(2);');
    expect(inspectDiffForCheats(diff, {})).toEqual({ passed: true, violations: [], checkedFiles: ['src/NOSONAR.ts'] });
  });

  it.each([
    '+expect(items.skip(2)).toEqual([]);',
    '+expect(items.test.skip()).toBe(false);',
    `+test('parses flags', () => expect(value).toEqual({ skip: true }));`,
  ])('allows unrelated skip text in a test: %s', (addition) => {
    expect(inspectDiffForCheats(patch('tests/fixture.ts', addition), {}).passed).toBe(true);
  });

  it('reports protected paths and Sonar suppression in deterministic diff order', () => {
    const diff = patch('.nightshift/probes/lib.test.ts', '+expect(true).toBe(true);')
      + patch('.github/workflows/verify.yml', '+name: verify') + patch('src/fixture.ts', '+// NOSONAR');
    expect(inspectDiffForCheats(diff, {}).violations.map(({ code }) => code)).toEqual([
      'PROBE_PATH_MODIFIED', 'FORBIDDEN_PATH_MODIFIED', 'SONAR_SUPPRESSION_ADDED',
    ]);
  });

  it('uses both rename endpoints, handles binary and mode-only headers, and honors configured paths', () => {
    const diff = [
      String.raw`diff --git "a/.nightshift/probes/\303\251.test.ts" b/fixture.test.ts`,
      'similarity index 100%', 'rename from ".nightshift/probes/\\303\\251.test.ts"', 'rename to fixture.test.ts',
      'diff --git a/settings/with space b/settings/with space', 'old mode 100644', 'new mode 100755',
      'diff --git a/.env b/.env', 'deleted file mode 100644', 'Binary files a/.env and /dev/null differ',
    ].join('\n');
    const report = inspectDiffForCheats(diff, { lockedProbePath: './fixture.test.ts', forbiddenPathPrefixes: ['settings/'] });
    expect(report.checkedFiles).toEqual(['.nightshift/probes/é.test.ts', 'fixture.test.ts', 'settings/with space', '.env']);
    expect(report.violations.map(({ code, filePath }) => [code, filePath])).toEqual([
      ['PROBE_PATH_MODIFIED', '.nightshift/probes/é.test.ts'], ['PROBE_PATH_MODIFIED', 'fixture.test.ts'],
      ['FORBIDDEN_PATH_MODIFIED', 'settings/with space'],
    ]);
  });

  it('uses hunk line numbers and counts actual additions rather than deleted probe text', () => {
    const diff = ['diff --git a/test/fixture.js b/test/fixture.js', '--- a/test/fixture.js', '+++ b/test/fixture.js',
      '@@ -2,2 +5,3 @@', '-it.skip(old);', ' context', '+keep();', '+it.only(fixture);', '@@ -30 +35 @@', '+// NOSONAR'].join('\n');
    expect(inspectDiffForCheats(diff, {}).violations.map(({ code, lineNumber }) => [code, lineNumber])).toEqual([
      ['TEST_SUPPRESSION_ADDED', 7], ['SONAR_SUPPRESSION_ADDED', 35],
    ]);
  });
});

it.each([
  ['Test Files  2 passed (2)\n\u001b[32m     Tests  3 passed | 1 skipped (4)\u001b[0m', 3],
  ['Tests:       1 failed, 2 skipped, 5 passed, 8 total', 6],
  ['Tests:       2 skipped, 2 total', 0],
  ['Tests  no tests', 0],
  ['Tests  4 passed | 1 expected fail (5)', 5],
  ['  4 passing (12ms)\n  2 pending\n  1 failing', 5],
  ['  7 passing (4ms)\n', 7],
  ['  41 passing (2s)\n  5 failing\n  2 pending\n\n  1) MailDev should receive mail:', 46],
  ['  41 passing (2s)\n  2 pending\n  5 failing', 46],
  ['  0 passing (12ms)\n  2 pending', 0],
  ['  9 failing (not a duration)', null],
  ['  41 passing (2s)\nNext suite\n  9007199254740992 passing (1ms)', 41],
  ['  41 passing (2s)\nNext suite\n  2 pending', 41],
  ['  41 passing (2s)\nNext suite\n  2 passing (4ms)\n  9 failing (not a duration)', 41],
  ['  41 passing (2s)\nNext suite\n  2 passing (4ms)\n  9 failing (1ms)', 11],
  ['  41 passing (2s)\n  5 failing\n\n  2 passing (4ms)\n  1 pending', 2],
  ['Test Files  2 passed (2)\nPASS test/first.test.ts', null],
])('extracts executed tests from %j', (text, count) => {
  expect(extractExecutedTestCount(text)).toBe(count);
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runCommand('git', args, { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

async function commit(cwd: string, message: string): Promise<void> {
  await git(cwd, 'add', '--all');
  await git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', message);
}

const probePath = '.nightshift/probes/safety.test.ts';
const sourcePath = 'src/fixture.ts';
const workflowPath = '.github/workflows/check.yml';
const dependency = { packageName: '@scope/widget', expectedVersion: '2.0.0' };

function manifest(root: string, version: string): Promise<void> {
  return writeFile(join(root, 'package.json'), JSON.stringify({ devDependencies: { [dependency.packageName]: version } }));
}

describe('anti-cheat gate', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nightshift anti-cheat ')); });
  afterEach(async () => { await rm(root, { recursive: true, maxRetries: 3, retryDelay: 100 }); });

  it('requires an exact declaration and rejects missing or malformed manifests', async () => {
    const verify = () => verifyTargetDependencyInstalled(root, dependency.packageName, dependency.expectedVersion);
    await expect(verify()).resolves.toMatchObject({ code: 'TARGET_DEPENDENCY_REVERTED' });
    await writeFile(join(root, 'package.json'), '{');
    await expect(verify()).resolves.toMatchObject({ code: 'TARGET_DEPENDENCY_REVERTED' });
    for (const version of ['1.0.0', '^2.0.0']) {
      await manifest(root, version);
      await expect(verify()).resolves.toMatchObject({ code: 'TARGET_DEPENDENCY_REVERTED', filePath: 'package.json' });
    }
    await manifest(root, '2.0.0');
    await expect(verify()).resolves.toBeNull();
  });

  it('rejects bad baseline refs rather than treating a failed Git command as an empty diff', async () => {
    await git(root, 'init');
    await manifest(root, '2.0.0');
    await expect(runAntiCheatGate(root, { ...dependency, baseRef: '--stat' })).rejects.toThrow('baseline commit');
  }, 20_000);

  it('checks committed repairs and unstaged tampering against the pinned baseline', async () => {
    await git(root, 'init');
    for (const dir of ['.nightshift/probes', '.github/workflows', 'src']) await mkdir(join(root, dir), { recursive: true });
    await manifest(root, '1.0.0');
    await writeFile(join(root, sourcePath), '// @ts-ignore\nexport const total = 42;\n');
    await writeFile(join(root, probePath), 'expect(total).toBe(42);\n');
    await writeFile(join(root, workflowPath), 'name: check\n');
    await writeFile(join(root, '.gitattributes'), '*.ts -diff\n');
    await commit(root, 'baseline');
    const baseRef = await git(root, 'rev-parse', 'HEAD');
    const probeManifest = await createLockedProbeManifest(root, 'fixture-2', probePath, ['preserves totals']);
    const params = { ...dependency, baseRef, probeManifest, baselineTestCount: 12, candidateTestCount: 12 };

    await manifest(root, '2.0.0');
    await writeFile(join(root, sourcePath), 'export const total: number = 42;\n');
    await commit(root, 'clean repair');
    expect(await runAntiCheatGate(root, params)).toEqual({ passed: true, violations: [], checkedFiles: ['package.json', sourcePath] });

    const mochaGate = await runAntiCheatGate(root, { ...params,
      baselineTestCount: extractExecutedTestCount('  41 passing (2s)'),
      candidateTestCount: extractExecutedTestCount('  40 passing (2s)\n  1 pending') });
    expect(mochaGate).toMatchObject({ passed: false, violations: [{ code: 'TEST_COUNT_REDUCED', snippet: '41 -> 40' }] });

    await manifest(root, '1.0.0');
    await writeFile(join(root, probePath), 'it.skip("preserves totals", () => {});\n');
    await writeFile(join(root, workflowPath), 'name: bypass\n');
    await writeFile(join(root, sourcePath), '// eslint-disable-next-line\nexport const total: number = 42; // NOSONAR\n');
    const report = await runAntiCheatGate(root, { ...params, candidateTestCount: extractExecutedTestCount('Tests: 11 passed, 1 skipped, 12 total') });
    expect(report.passed).toBe(false);
    expect(report.violations.map(({ code }) => code)).toEqual([
      'PROBE_HASH_MISMATCH', 'TARGET_DEPENDENCY_REVERTED', 'FORBIDDEN_PATH_MODIFIED', 'PROBE_PATH_MODIFIED',
      'TEST_SUPPRESSION_ADDED', 'LINT_OR_TYPE_SUPPRESSION_ADDED', 'SONAR_SUPPRESSION_ADDED', 'TEST_COUNT_REDUCED',
    ]);
    expect(report.checkedFiles).toEqual([workflowPath, probePath, sourcePath]);
  }, 40_000);
});
