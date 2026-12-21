import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertInitialCheckout, auditUpgrade, checkoutFingerprint, engineerGit, hasRepairChanges, untrackedFiles } from '../src/agents/engineer-audit.js';
import { assertSafeGeneratedOutput, GeneratedOutputBudgetExceededError } from '../src/agents/generated-output.js';
import type { EngineeringInput } from '../src/agents/migration-engineer.js';
import { cleanCheckout, previewTree } from '../src/workflows/pr-lifecycle-git.js';
import { restoreRegressionSnapshot } from '../src/workflows/regression-rollback.js';

const candidate = { repoId: 'fixture', idempotencyKey: 'fixture-widget-2', packageName: 'widget', targetVersion: '2.0.0',
  currentVersion: '1.0.0', semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 1 };
const output = '.nyc_output';
const report = 'e24e26b0-392a-4e57-8469-bddd023fcf41.json';
const nextReport = '745116cb-e8c7-4835-933c-38b5b94aa265.json';

async function write(cwd: string, file: string, content = '{}') {
  await writeFile(join(cwd, file), content);
}

async function commit(cwd: string): Promise<string> {
  await engineerGit(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null',
    '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Fixture baseline');
  return (await engineerGit(cwd, 'rev-parse', 'HEAD')).trim();
}

const auditContext = (cwd: string, head: string) => ({ cwd, pinned: head, head, candidate, baselineCount: null });
const upgrade = (cwd: string) => write(cwd, 'package.json', '{"dependencies":{"widget":"2.0.0"}}\n');

let root: string;
beforeEach(async () => { root = await mkdtemp(join(await realpath(tmpdir()), 'nightshift nyc ')); });
afterEach(async () => { await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });

async function fixture(ignore = '/.nyc_output/\n/coverage/\n', withTrackedOutput = false) {
  const source = join(root, 'source');
  const cwd = join(root, 'worktree');
  const state = join(root, 'state');
  await mkdir(source);
  await mkdir(state);
  await engineerGit(source, 'init', '--quiet');
  await write(source, '.gitignore', ignore);
  await write(source, 'package.json', '{"dependencies":{"widget":"1.0.0"}}\n');
  await write(source, 'app.js', 'export const answer = 42;\n');
  await engineerGit(source, 'add', '--all');
  if (withTrackedOutput) {
    await mkdir(join(source, output));
    await write(source, `${output}/${report}`, '{"coverage":0}\n');
    await engineerGit(source, 'add', '-f', '--', `${output}/${report}`);
  }
  const head = await commit(source);
  await engineerGit(source, 'worktree', 'add', '--detach', cwd, head);
  return { cwd, head, state, source };
}

describe('ignored root NYC output', () => {
  it('survives baseline and engineering fingerprints and never enters the staged tree', async () => {
    const { cwd, head, state } = await fixture();
    const baseline = await checkoutFingerprint(cwd);
    const context = auditContext(cwd, head);
    await mkdir(join(cwd, output, 'processinfo'), { recursive: true });
    await write(cwd, `${output}/${report}`);
    await write(cwd, `${output}/processinfo/${report}`);
    await write(cwd, `${output}/processinfo/index.json`);
    await mkdir(join(cwd, 'coverage', 'lcov-report'), { recursive: true });
    await write(cwd, 'coverage/coverage-final.json');
    await write(cwd, 'coverage/lcov.info', 'TN:\n');
    await write(cwd, 'coverage/lcov-report/index.html', '<html></html>');
    expect(await engineerGit(cwd, 'ls-files', '--others', '--ignored', '--exclude-standard', '--', `${output}/`))
      .toContain(`${output}/${report}`);
    expect(await untrackedFiles(cwd)).toEqual([]);
    await expect(assertInitialCheckout(cwd, head)).resolves.toBeUndefined();
    expect(await checkoutFingerprint(cwd)).toBe(baseline);
    expect(await hasRepairChanges(context)).toBe(false);
    expect(await cleanCheckout(cwd, head)).toBe(true);
    expect(await previewTree(cwd, state)).toBe((await engineerGit(cwd, 'rev-parse', 'HEAD^{tree}')).trim());

    await upgrade(cwd);
    const tested = await checkoutFingerprint(cwd);
    const tree = await previewTree(cwd, state);
    await rm(join(cwd, output), { recursive: true });
    expect(await checkoutFingerprint(cwd)).toBe(tested);
    await mkdir(join(cwd, output));
    await write(cwd, `${output}/${nextReport}`, '{"coverage":1}');
    expect(await checkoutFingerprint(cwd)).toBe(tested);
    expect(await previewTree(cwd, state)).toBe(tree);
    expect(await auditUpgrade(context, true)).toMatchObject({ passed: true });
  });

  it('restores a regression snapshot with ignored reports but not unrelated additions', async () => {
    const { cwd, head, source, state } = await fixture();
    const testCommand = 'node --test';
    const input: EngineeringInput = { worktreePath: cwd, candidate, baseRef: head, maxRetries: 3,
      repo: { id: 'fixture', name: 'Fixture', repoUrl: 'https://example.invalid/fixture', localPath: source, baseBranch: 'main',
        testCommand, sonarProjectKey: 'fixture', maxOpenPrs: 1 },
      migrationPlan: { idempotencyKey: candidate.idempotencyKey, affectedFiles: ['app.js'], breakingChanges: [], sonarRiskNotes: [],
        shouldDefer: false, deferReason: null },
      baseline: { testCommand, normalizedOutput: 'fixture', result: { stage: 'ORIGINAL', classification: 'BASELINE_PASS',
        existingTestsPassed: true, probeTestsPassed: true, normalizedDiffSummary: 'fixture', durationMs: 0 } },
    };
    await upgrade(cwd);
    const fingerprint = await checkoutFingerprint(cwd);
    const snapshot = { head, fingerprint, indexTree: (await engineerGit(cwd, 'write-tree')).trim(), worktreeTree: await previewTree(cwd, state) };
    await write(cwd, 'app.js', 'export const answer = -1;\n');
    await mkdir(join(cwd, output));
    await write(cwd, `${output}/${report}`);
    await write(cwd, 'unexpected.txt');
    await expect(restoreRegressionSnapshot(cwd, state, input, snapshot, fingerprint)).rejects.toThrow();
    await rm(join(cwd, 'unexpected.txt'));
    await expect(restoreRegressionSnapshot(cwd, state, input, snapshot, fingerprint)).resolves.toBeUndefined();
    expect(await checkoutFingerprint(cwd)).toBe(fingerprint);
  });

  it('still audits an unignored UUID report within the root', async () => {
    const { cwd, head } = await fixture(`/${output}/${report}\n`);
    await upgrade(cwd);
    const before = await checkoutFingerprint(cwd);
    await mkdir(join(cwd, output));
    await write(cwd, `${output}/${report}`);
    await write(cwd, `${output}/${nextReport}`);
    expect(await untrackedFiles(cwd)).toEqual([`${output}/${nextReport}`]);
    expect(await checkoutFingerprint(cwd)).not.toBe(before);
    expect((await auditUpgrade(auditContext(cwd, head), true)).violations)
      .toContainEqual(expect.objectContaining({ code: 'FORBIDDEN_PATH_MODIFIED' }));
  });

  it('keeps ignored non-reports visible within the root', async () => {
    const { cwd, head } = await fixture();
    await upgrade(cwd);
    await mkdir(join(cwd, output, 'unexpected'), { recursive: true });
    await write(cwd, `${output}/.env`, 'FIXTURE=synthetic\n');
    await write(cwd, `${output}/app.mjs`, '// @ts-ignore\n');
    await write(cwd, `${output}/index.json`);
    await write(cwd, `${output}/unexpected/${report}`);
    expect(await untrackedFiles(cwd)).toEqual([`${output}/.env`, `${output}/app.mjs`, `${output}/index.json`, `${output}/unexpected/${report}`]);
    expect((await auditUpgrade(auditContext(cwd, head))).violations)
      .toContainEqual(expect.objectContaining({ code: 'LINT_OR_TYPE_SUPPRESSION_ADDED' }));
  });

  it('still audits nested ignored NYC, protected configuration and tracked output', async () => {
    const { cwd, head } = await fixture('.nyc_output/\n.nycrc*\n', true);
    const context = auditContext(cwd, head);
    await upgrade(cwd);
    const before = await checkoutFingerprint(cwd);
    await write(cwd, `${output}/${report}`, '// NOSONAR\n');
    expect(await checkoutFingerprint(cwd)).not.toBe(before);
    expect(await auditUpgrade(context)).toMatchObject({ passed: false, violations: [
      expect.objectContaining({ code: 'SONAR_SUPPRESSION_ADDED' }),
    ] });
    await mkdir(join(cwd, 'nested', output), { recursive: true });
    await write(cwd, `nested/${output}/${report}`);
    await write(cwd, '.nycrc.json');
    expect(await untrackedFiles(cwd)).toEqual(['.nycrc.json', `nested/${output}/${report}`]);
    expect((await auditUpgrade(context)).violations).toContainEqual(expect.objectContaining({ code: 'FORBIDDEN_PATH_MODIFIED' }));
  });

  it('distinguishes an incomplete inspection from unsafe output and shares the budget across both roots', async () => {
    const { cwd } = await fixture();
    await mkdir(join(cwd, output));
    await mkdir(join(cwd, 'coverage'));
    await write(cwd, `${output}/${report}`);
    await write(cwd, 'coverage/coverage-final.json');
    await expect(assertSafeGeneratedOutput(cwd, 1)).rejects.toBeInstanceOf(GeneratedOutputBudgetExceededError);
    await expect(assertSafeGeneratedOutput(cwd, 2)).resolves.toBeUndefined();
  });

  it.each([output, `${output}/processinfo`, 'coverage', 'coverage/lcov-report', 'build', 'dist'])('rejects an empty directory redirect at %s', async (directory) => {
    const { cwd, head } = await fixture();
    const outside = join(root, 'outside');
    await mkdir(outside);
    await mkdir(dirname(join(cwd, directory)), { recursive: true });
    await symlink(outside, join(cwd, directory), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(assertInitialCheckout(cwd, head)).rejects.toThrow();
    await expect(checkoutFingerprint(cwd)).rejects.toThrow();
    await upgrade(cwd);
    expect(await auditUpgrade(auditContext(cwd, head), true)).toMatchObject({ passed: false, violations: [
      expect.objectContaining({ code: 'FORBIDDEN_PATH_MODIFIED' }),
    ] });
  });

  it.each([`${output}/${report}`, 'coverage/coverage-final.json'])('rejects %s hardlinked to tracked source', async (file) => {
    const { cwd, head } = await fixture();
    await mkdir(dirname(join(cwd, file)), { recursive: true });
    await link(join(cwd, 'app.js'), join(cwd, file));
    await expect(assertInitialCheckout(cwd, head)).rejects.toThrow();
    await expect(checkoutFingerprint(cwd)).rejects.toThrow();
    await upgrade(cwd);
    expect(await auditUpgrade(auditContext(cwd, head), true)).toMatchObject({ passed: false, violations: [
      expect.objectContaining({ code: 'FORBIDDEN_PATH_MODIFIED' }),
    ] });
  });
});
