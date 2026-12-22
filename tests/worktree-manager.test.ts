import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TargetRepoConfig, UpgradeCandidate } from '../src/contracts/schemas.js';
import { runCommand } from '../src/engine/process-runner.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';
import { acquirePinnedWorktree, cleanupStaleWorktrees, createWorktree, pinnedWorktreePath, removeWorktree, worktreeFailure } from '../src/engine/worktree-manager.js';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runCommand('git', args, { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr}`);
  return result.stdout.trim();
}

const packageName = '@scope/sample';
const key = upgradeKey('demo', packageName, '2.0.0');
const candidate: UpgradeCandidate = { idempotencyKey: key, repoId: 'demo', packageName, currentVersion: '1.0.0', targetVersion: '2.0.0', semverDiff: 'major', advisoryCount: 0, priorityScore: 3 };

describe('worktree manager with real Git', () => {
  let cwd: string;
  let root: string;
  let repo: TargetRepoConfig;

  beforeEach(async () => {
    cwd = await realpath(await mkdtemp(join(tmpdir(), 'nightshift git ')));
    root = join(cwd, 'isolated trees');
    const checkout = join(cwd, 'primary');
    await git(cwd, 'init', '-b', 'main', checkout);
    repo = { id: 'demo', name: 'Demo', repoUrl: 'https://github.com/example/demo', localPath: checkout, baseBranch: 'main', testCommand: 'npm test', sonarProjectKey: 'demo', maxOpenPrs: 3 };
    await writeFile(join(checkout, 'fixture.txt'), 'baseline');
    await git(checkout, 'add', 'fixture.txt');
    await git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Fixture');
  }, 20_000);

  afterEach(async () => { await rm(cwd, { recursive: true, maxRetries: 3, retryDelay: 100 }); });

  it('creates an isolated branch, handles explicit reset, and removes the dirty worktree', async () => {
    const created = await createWorktree(repo, candidate, { worktreeRoot: root });
    expect(created).toEqual({ worktreePath: join(root, key), branchName: `nightshift/${key}` });
    expect(await git(created.worktreePath, 'branch', '--show-current')).toBe(created.branchName);
    await writeFile(join(created.worktreePath, 'fixture.txt'), 'changed');
    expect(await readFile(join(repo.localPath, 'fixture.txt'), 'utf8')).toBe('baseline');
    expect(await git(repo.localPath, 'status', '--porcelain')).toBe('');
    await expect(createWorktree(repo, candidate, { worktreeRoot: root })).rejects.toThrow('live owner');
    await expect(createWorktree(repo, candidate, { worktreeRoot: root, resetIfExists: true })).resolves.toEqual(created);
    expect(await readFile(join(created.worktreePath, 'fixture.txt'), 'utf8')).toBe('baseline');
    await writeFile(join(created.worktreePath, 'fixture.txt'), 'dirty');
    await removeWorktree(repo, created.worktreePath, created.branchName, root);
    expect(await git(repo.localPath, 'worktree', 'list', '--porcelain')).not.toContain(created.branchName);
    expect(await git(repo.localPath, 'branch', '--list', created.branchName)).toBe('');
    expect(await git(repo.localPath, 'status', '--porcelain')).toBe('');
  }, 30_000);

  it('recovers a clean orphan with an exited owner but preserves live and unrelated worktrees', async () => {
    const { worktreePath, branchName } = await createWorktree(repo, candidate, { worktreeRoot: root });
    const unrelated = join(root, 'unrelated');
    await git(repo.localPath, 'worktree', 'add', '-b', 'unrelated', unrelated);
    await expect(cleanupStaleWorktrees(repo, root)).resolves.toEqual({ removed: [], skipped: [expect.stringContaining(key)], failed: [], pruned: true });
    const child = await runCommand(process.execPath, ['-e', 'console.log(process.pid)'], { cwd });
    expect(child.exitCode).toBe(0);
    await writeFile(join(root, '.owners', key), child.stdout.trim());
    const summary = await cleanupStaleWorktrees(repo, root);
    expect(summary).toEqual({ removed: [expect.stringContaining(key)], skipped: [], failed: [], pruned: true });
    await expect(readFile(join(worktreePath, 'fixture.txt'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(unrelated, 'fixture.txt'), 'utf8')).toBe('baseline');
    expect(await git(repo.localPath, 'branch', '--list', branchName)).toContain(branchName);
  }, 30_000);

  it('leaves dirty orphaned work intact for an explicit recovery decision', async () => {
    const { worktreePath } = await createWorktree(repo, candidate, { worktreeRoot: root });
    await writeFile(join(worktreePath, 'fixture.txt'), 'uncommitted recovery data');
    await rm(join(root, '.owners', key));
    const summary = await cleanupStaleWorktrees(repo, root);
    expect(summary.removed).toEqual([]);
    expect(summary.failed).toEqual([{ worktreePath: expect.stringContaining(key), reason: expect.stringContaining('orphan') }]);
    expect(await readFile(join(worktreePath, 'fixture.txt'), 'utf8')).toBe('uncommitted recovery data');
  }, 20_000);

  it('creates isolated compact pinned worktrees under a long configuration root', async () => {
    const tracked = `${'x'.repeat(55)}.txt`;
    await writeFile(join(repo.localPath, tracked), 'portable fixture');
    await git(repo.localPath, 'add', tracked);
    await git(repo.localPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Long path fixture');
    const baseRef = await git(repo.localPath, 'rev-parse', 'HEAD');
    const rootName = 'r'.repeat(220 - cwd.length - 1 - 66 - key.length);
    const worktreeRoot = join(cwd, rootName);
    const owner = 'a'.repeat(64);
    const input = { repo, candidate, worktreeRoot, baseRef, owner, layout: 'compact-v1' as const };
    const oldPath = join(worktreeRoot, 'a'.repeat(64), key);
    expect([oldPath.length, join(oldPath, tracked).length]).toEqual([220, 280]);
    const first = await acquirePinnedWorktree(input);
    expect(first.branchName).toBe(`nightshift/${key}`);
    expect([first.worktreePath.length, join(first.worktreePath, tracked).length]).toEqual([133, 193]);
    expect(await readFile(join(first.worktreePath, tracked), 'utf8')).toBe('portable fixture');
    await expect(acquirePinnedWorktree(input, true)).resolves.toEqual(first);
    await expect(acquirePinnedWorktree({ ...input, owner: `${owner.slice(0, 24)}${'b'.repeat(40)}` }, true))
      .rejects.toMatchObject({ reason: 'OWNERSHIP_MISMATCH' });
    const secondCandidate = { ...candidate, targetVersion: '3.0.0', idempotencyKey: upgradeKey(repo.id, packageName, '3.0.0') };
    const second = await acquirePinnedWorktree({ ...input, candidate: secondCandidate, owner: 'b'.repeat(64) });
    expect(second.worktreePath).not.toBe(first.worktreePath);
    expect(second.branchName).not.toBe(first.branchName);
    expect(await readFile(`${first.worktreePath}.owner`, 'utf8')).toBe(owner);
  }, 30_000);

  it('rejects an unsafe Windows path budget without writing the branch or marker', async () => {
    if (process.platform !== 'win32') return;
    const tracked = `${'x'.repeat(119)}.txt`;
    await writeFile(join(repo.localPath, tracked), 'portable fixture');
    await git(repo.localPath, 'add', tracked);
    await git(repo.localPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Long path fixture');
    const worktreeRoot = join(cwd, 'r'.repeat(150 - cwd.length - 1));
    const input = { repo, candidate, worktreeRoot, baseRef: await git(repo.localPath, 'rev-parse', 'HEAD'), owner: 'a'.repeat(64), layout: 'compact-v1' as const };
    await expect(acquirePinnedWorktree(input)).rejects.toMatchObject({ reason: 'PATH_LENGTH' });
    await expect(stat(`${pinnedWorktreePath(input)}.owner`)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await git(repo.localPath, 'branch', '--list', `nightshift/${key}`)).toBe('');
    expect(await git(repo.localPath, 'worktree', 'list', '--porcelain')).not.toContain(pinnedWorktreePath(input).replaceAll('\\', '/'));
  }, 20_000);

  it('sanitizes a real Git checkout failure and preserves the partial owner on retry', async () => {
    await writeFile(join(repo.localPath, '.gitattributes'), 'fixture.txt filter=private-fixture-marker\n');
    await git(repo.localPath, 'add', '.gitattributes');
    await git(repo.localPath, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Failing checkout fixture');
    await git(repo.localPath, 'config', 'filter.private-fixture-marker.smudge', 'false');
    await git(repo.localPath, 'config', 'filter.private-fixture-marker.required', 'true');
    const input = { repo, candidate, worktreeRoot: root, baseRef: await git(repo.localPath, 'rev-parse', 'HEAD'), owner: 'a'.repeat(64), layout: 'compact-v1' as const };
    const failure = await acquirePinnedWorktree(input).catch((error: unknown) => error);
    expect(worktreeFailure(failure)).toBe('GIT_EXECUTION_FAILED');
    expect(String(failure)).not.toMatch(/private-fixture-marker|fixture\.txt|fatal:/);
    expect(String(failure)).not.toContain(root);
    const marker = `${pinnedWorktreePath(input)}.owner`;
    const before = await git(repo.localPath, 'show-ref');
    const entries = await git(repo.localPath, 'worktree', 'list', '--porcelain');
    await expect(acquirePinnedWorktree(input)).rejects.toMatchObject({ reason: 'PARTIAL_CREATION' });
    expect(await readFile(marker, 'utf8')).toBe(input.owner);
    expect(await git(repo.localPath, 'show-ref')).toBe(before);
    expect(await git(repo.localPath, 'worktree', 'list', '--porcelain')).toBe(entries);
  }, 30_000);

  it('rejects invalid identity, missing base, and primary checkout removal', async () => {
    await expect(createWorktree(repo, { ...candidate, idempotencyKey: '../escape' }, { worktreeRoot: root })).rejects.toThrow('upgrade key');
    await expect(createWorktree({ ...repo, baseBranch: 'missing' }, candidate, { worktreeRoot: root })).rejects.toThrow('base branch');
    await expect(createWorktree(repo, candidate, { worktreeRoot: join(repo.localPath, 'unsafe') })).rejects.toThrow('outside target checkouts');
    await expect(removeWorktree(repo, repo.localPath, undefined, root)).rejects.toThrow('unrecognized worktree');
  }, 20_000);
});
