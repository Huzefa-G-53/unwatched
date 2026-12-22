import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';
import { acquirePinnedWorktree, removePinnedWorktree } from '../src/engine/worktree-manager.js';
import { runCli } from '../src/cli.js';
import { resumeShiftRun, runShiftPass } from '../src/workflows/shift-coordinator.js';
import { generateShiftReport } from '../src/workflows/shift-report.js';
import type { decodeUpgradeEvidence } from '../src/workflows/shift-evidence.js';
import { shiftStateStore } from '../src/workflows/shift-state.js';

it('persists a limited dry-run queue and reports it without starting upgrades', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'nightshift-shift-'));
  try {
    const localPath = join(cwd, 'target');
    await mkdir(localPath);
    await engineerGit(localPath, 'init', '-b', 'main');
    await writeFile(join(localPath, 'package.json'), '{}');
    await engineerGit(localPath, 'add', 'package.json');
    await engineerGit(localPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'baseline');
    const pinnedBaseRef = (await engineerGit(localPath, 'rev-parse', 'HEAD')).trim();
    const repo = { id: 'fixture', name: 'Fixture', localPath, repoUrl: 'https://github.com/fixture/app', baseBranch: 'main',
      testCommand: 'node --test', sonarProjectKey: 'fixture-app', maxOpenPrs: 3 };
    const discover = vi.fn(async () => ['zulu', 'alpha'].map(packageName => ({ packageName, repoId: repo.id, currentVersion: '1.0.0',
      targetVersion: '2.0.0', semverDiff: 'major' as const, priorityScore: 1, advisoryCount: 0, idempotencyKey: upgradeKey(repo.id, packageName, '2.0.0') })));
    const pipelineOptions = vi.fn(async () => { throw new Error('Dry-run must not invoke upgrades'); });
    const options = { cwd, repos: [repo], discover, pipelineOptions, dryRun: true, maxCandidates: 1 };
    const { runId, state } = await runShiftPass(options);
    expect(state).toMatchObject({ status: 'COMPLETED', mode: 'dry-run', reposScanned: 1 });
    expect(state.queue).toHaveLength(1);
    expect(state.queue[0]).toMatchObject({ candidate: { packageName: 'alpha' }, pinnedBaseRef, status: 'PENDING' });
    expect(pipelineOptions).not.toHaveBeenCalled();
    const runsRoot = join(cwd, 'runs');
    const outside = [localPath];
    const report = await generateShiftReport({ runsRoot, outside });
    expect(await readFile(report.markdown.path, 'utf8')).toContain(runId);
    expect(await generateShiftReport({ runsRoot, outside, runId })).toEqual(report);
    await writeFile(join(cwd, 'repos.json'), JSON.stringify([repo]));
    const filtered = await runCli(['run', '--dry-run', '--max-candidates=1', '--only=zulu@2.0.0'], cwd, discover);
    const filteredId = /^Run: (.+)$/m.exec(filtered)?.[1];
    expect(filteredId).toBeDefined();
    const selected = await (await shiftStateStore(join(cwd, 'runs'), filteredId!, [localPath])).read();
    expect(selected?.queue.map(item => item.candidate.packageName)).toEqual(['zulu']);
    expect((await runShiftPass({ ...options, only: 'zulu@3.0.0' })).state.queue).toEqual([]);
    const scopedDiscover = async () => (await discover()).map(candidate => candidate.packageName === 'zulu' ? {
      ...candidate, packageName: '@scope/zulu', idempotencyKey: upgradeKey(repo.id, '@scope/zulu', candidate.targetVersion),
    } : candidate);
    for (const only of ['@scope/zulu', '@scope/zulu@2.0.0']) {
      const { state: scoped } = await runShiftPass({ ...options, discover: scopedDiscover, only });
      expect(scoped.queue.map(item => item.candidate.packageName)).toEqual(['@scope/zulu']);
    }
    for (const only of ['', 'zulu@', 'zulu@latest', '@scope', 'zulu@^2.0.0', 'zulu zeta']) {
      await expect(runCli(['run', '--dry-run', `--only=${only}`], cwd, discover)).rejects.toThrow('Could not complete shift command');
    }
    const store = await shiftStateStore(runsRoot, runId, outside);
    const savedItem = state.queue[0]!;
    const promoted = { ...savedItem, status: 'COMPLETED' as const, outcome: 'PROMOTED_READY', pullNumber: 7,
      report: { status: 'PROMOTED_READY' as const, repoName: 'Fixture', recordedAt: state.updatedAt, attemptsUsed: 0,
        headSha: pinnedBaseRef, prUrl: 'https://github.com/fixture/app/pull/7', verifiedPromotion: true as const } };
    await store.write({ ...state, mode: 'publish', queue: [promoted] });
    const ready = await generateShiftReport({ runsRoot, outside, runId });
    const markdown = await readFile(ready.markdown.path, 'utf8');
    expect(markdown).toContain('https://github.com/fixture/app/pull/7');
    expect(markdown).toContain('Promotion not verified');
    expect(markdown).toContain('Anti-cheat: not recorded');
    expect(markdown).not.toContain('matches PR head');
    const evidence: ReturnType<typeof decodeUpgradeEvidence> = {
      stageSummary: { original: 'BASELINE_PASS', rawUpgrade: 'BEHAVIORAL_REGRESSION', repairedUpgrade: 'CLEAN_UPGRADE' },
      antiCheatPassed: true, violationCodes: [], probeDigest: '1'.repeat(64), canPromoteToReady: true,
      sonar: { status: 'OK', analyzedHeadSha: pinnedBaseRef, matchesExpectedHead: true, newIssuesCount: 0 }, diagnosis: 'BREAKING_API',
      behavior: { original: { suite: 'passed', probe: 'passed' }, raw: { suite: 'passed', probe: 'failed' },
        repaired: { suite: 'passed', probe: 'passed' }, probeDetectedChange: true, probeIntegrity: 'verified',
        cleanInstall: { head: pinnedBaseRef, tree: (await engineerGit(localPath, 'rev-parse', 'HEAD^{tree}')).trim(),
          probeDigest: '1'.repeat(64), result: 'passed' } } };
    await store.write({ ...state, mode: 'publish', queue: [{ ...promoted,
      report: { ...promoted.report, evidence, reviewDecision: 'NOISE_FALSE_POSITIVE' } }] });
    expect((await store.read())?.queue[0]?.report?.evidence).toEqual(evidence);
    const recorded = await generateShiftReport({ runsRoot, outside, runId });
    for (const path of [recorded.markdown.path, recorded.html.path]) {
      const content = await readFile(path, 'utf8');
      expect(content).toContain('Ready for review');
      expect(content).toContain('regression caught in Stage B and repaired in Stage C');
      expect(content).toContain('SonarQube new issues: 0');
    }
    const { verifiedPromotion, ...unverifiedReport } = promoted.report;
    expect(verifiedPromotion).toBe(true);
    await store.write({ ...state, mode: 'publish', queue: [{ ...promoted, report: unverifiedReport }] });
    const unverified = await generateShiftReport({ runsRoot, outside, runId });
    expect(await readFile(unverified.markdown.path, 'utf8')).toContain('Promotion not verified');
    const blocked = { ...unverifiedReport, status: 'CHEAT_ABORT' as const, evidence: { ...evidence,
      antiCheatPassed: false, violationCodes: ['TEST_COUNT_REDUCED' as const], canPromoteToReady: false } };
    await store.write({ ...state, mode: 'publish', queue: [{ ...promoted, status: 'FAILED', outcome: 'CHEAT_ABORT', report: blocked }] });
    const blockedReport = await generateShiftReport({ runsRoot, outside, runId });
    expect(await readFile(blockedReport.markdown.path, 'utf8')).toContain('TEST\\_COUNT\\_REDUCED');
    expect(await readFile(blockedReport.html.path, 'utf8')).toContain('TEST_COUNT_REDUCED');
    await store.write({ ...state, status: 'RUNNING' });
    await expect(resumeShiftRun({ ...options, runId })).rejects.toThrow('still alive');
    await expect(runCli(['resume', '../target'], cwd)).rejects.toThrow('runId');
    await expect(runCli(['run', '--max-candidates', '1.5'], cwd)).rejects.toThrow('Could not complete shift command');
    const pinned = { repo, candidate: savedItem.candidate, worktreeRoot: join(cwd, 'worktrees'), baseRef: pinnedBaseRef, owner: 'a'.repeat(64) };
    const { worktreePath, branchName } = await acquirePinnedWorktree(pinned);
    await rm(worktreePath, { recursive: true });
    const verify = vi.fn(async () => false);
    await removePinnedWorktree(pinned, pinnedBaseRef, verify);
    expect(verify).not.toHaveBeenCalled();
    expect(await engineerGit(localPath, 'worktree', 'list', '--porcelain')).not.toContain(branchName);
    expect(await engineerGit(localPath, 'branch', '--list', branchName)).toBe('');
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}, 60_000);
