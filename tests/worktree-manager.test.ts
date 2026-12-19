import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TargetRepoConfig, UpgradeCandidate } from '../src/contracts/schemas.js';
import { runCommand } from '../src/engine/process-runner.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';
import { cleanupStaleWorktrees, createWorktree, removeWorktree } from '../src/engine/worktree-manager.js';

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

  it('rejects invalid identity, missing base, and primary checkout removal', async () => {
    await expect(createWorktree(repo, { ...candidate, idempotencyKey: '../escape' }, { worktreeRoot: root })).rejects.toThrow('upgrade key');
    await expect(createWorktree({ ...repo, baseBranch: 'missing' }, candidate, { worktreeRoot: root })).rejects.toThrow('base branch');
    await expect(createWorktree(repo, candidate, { worktreeRoot: join(repo.localPath, 'unsafe') })).rejects.toThrow('outside target checkouts');
    await expect(removeWorktree(repo, repo.localPath, undefined, root)).rejects.toThrow('unrecognized worktree');
  }, 20_000);
});
