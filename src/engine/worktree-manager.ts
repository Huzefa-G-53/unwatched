import { lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { runCommand } from './process-runner.js';
import type { ProcessResult } from './process-runner.js';
import { BRANCH_PREFIX, upgradeKey } from './upgrade-identity.js';

const defaultRoot = '.worktrees/targets';
const BRANCH_REF = 'refs/heads/';
const KEY_PATTERN = /^dep-[a-z0-9.-]+$/;
const LEASE_DIRECTORY = '.owners';
const MANAGED_REF_PREFIX = `${BRANCH_REF}${BRANCH_PREFIX}`;

export interface WorktreeOptions { worktreeRoot?: string; resetIfExists?: boolean }
export interface ManagedWorktree { worktreePath: string; branchName: string }
export interface CleanupSummary {
  removed: string[];
  skipped: string[];
  failed: { worktreePath: string; reason: string }[];
  pruned: boolean;
}

interface WorktreeEntry { path: string; ref?: string; locked: boolean; bare: boolean }

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function pathKey(path: string): string {
  const normalized = normalize(resolve(path));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function parseWorktrees(raw: string): WorktreeEntry[] {
  return raw.split('\0\0').flatMap((block) => {
    const [path, ...fields] = block.split('\0');
    if (!path?.startsWith('worktree ')) return [];
    const branch = fields.find((field) => field.startsWith('branch '));
    return [{ path: path.slice(9), ...(branch ? { ref: branch.slice(7) } : {}),
      locked: fields.some((field) => field === 'locked' || field.startsWith('locked ')), bare: fields.includes('bare') }];
  });
}

function managedKey(entry: WorktreeEntry, root: string): string | undefined {
  const key = basename(entry.path);
  if (entry.bare || pathKey(dirname(entry.path)) !== pathKey(root) || !KEY_PATTERN.test(key)) return undefined;
  return entry.ref === `${MANAGED_REF_PREFIX}${key.slice(4)}` ? key : undefined;
}

function git(repo: TargetRepoConfig, args: readonly string[]): Promise<ProcessResult> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  return runCommand('git', ['-C', resolve(repo.localPath), '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: resolve(repo.localPath), env,
  });
}

function requireSuccess(result: ProcessResult, action: string): void {
  if (result.exitCode === 0 && !result.timedOut) return;
  const detail = result.timedOut ? 'timed out' : result.stderr.trim() || `exit ${result.exitCode}`;
  throw new Error(`git ${action}: ${detail}`);
}

async function list(repo: TargetRepoConfig): Promise<WorktreeEntry[]> {
  const result = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
  requireSuccess(result, 'worktree list');
  return parseWorktrees(result.stdout);
}

async function resolveRoot(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch (error) {
    const parent = dirname(absolute);
    if (parent === absolute || !hasCode(error, 'ENOENT')) throw error;
    return join(await resolveRoot(parent), basename(absolute));
  }
}

function leasePath(root: string, key: string): string {
  return join(root, LEASE_DIRECTORY, key);
}

async function leaseOwner(root: string, key: string): Promise<number | undefined> {
  let text: string;
  try {
    text = await readFile(leasePath(root, key), 'utf8');
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  }
  const pid = Number(text);
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid worktree owner record');
  try {
    process.kill(pid, 0);
    return pid;
  } catch (error) {
    if (hasCode(error, 'ESRCH')) return undefined;
    if (hasCode(error, 'EPERM')) return pid;
    throw error;
  }
}

async function dropLease(root: string, key: string): Promise<void> {
  try {
    await unlink(leasePath(root, key));
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error;
  }
}

async function removeRegistered(repo: TargetRepoConfig, entry: WorktreeEntry): Promise<void> {
  if (entry.locked) throw new Error(`Worktree is locked: ${entry.path}`);
  let result = await git(repo, ['worktree', 'remove', '--', entry.path]);
  if (result.exitCode === 0 || result.timedOut) return requireSuccess(result, 'worktree remove');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    result = await git(repo, ['worktree', 'remove', '--force', '--', entry.path]);
    if (result.exitCode === 0 || result.timedOut || process.platform !== 'win32') break;
    if (attempt === 0) await delay(150);
  }
  requireSuccess(result, 'worktree remove');
}

async function prune(repo: TargetRepoConfig): Promise<void> {
  requireSuccess(await git(repo, ['worktree', 'prune']), 'worktree prune');
}

async function verifyBase(repo: TargetRepoConfig): Promise<string> {
  const ref = `${BRANCH_REF}${repo.baseBranch}`;
  requireSuccess(await git(repo, ['check-ref-format', ref]), 'check-ref-format (base branch)');
  const result = await git(repo, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]);
  requireSuccess(result, 'rev-parse (base branch)');
  return result.stdout.trim();
}

async function resetBranch(repo: TargetRepoConfig, branch: string, base: string): Promise<void> {
  const ref = `${BRANCH_REF}${branch}`;
  const exists = await git(repo, ['show-ref', '--verify', '--quiet', '--', ref]);
  if (exists.exitCode === 1 && !exists.timedOut) return;
  requireSuccess(exists, 'show-ref');
  const merged = await git(repo, ['merge-base', '--is-ancestor', ref, base]);
  if (merged.exitCode === 1) throw new Error(`Refusing to reset ${branch}: it contains commits outside the base branch`);
  requireSuccess(merged, 'merge-base');
}

async function ensureUnoccupied(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return;
    throw error;
  }
  throw new Error(`Worktree destination already exists: ${path}`);
}

async function acquireLease(root: string, key: string, reset: boolean): Promise<boolean> {
  const owner = await leaseOwner(root, key);
  if (owner === process.pid && reset) return false;
  if (owner !== undefined) throw new Error('Worktree has a live owner');
  await dropLease(root, key);
  await mkdir(join(root, LEASE_DIRECTORY), { recursive: true });
  await writeFile(leasePath(root, key), String(process.pid), { flag: 'wx', mode: 0o600 });
  return true;
}

function checkPlacement(root: string, entries: WorktreeEntry[]): void {
  const rootPath = pathKey(root);
  for (let cursor = rootPath; ; cursor = dirname(cursor)) {
    if (entries.some((entry) => pathKey(entry.path) === cursor)) throw new Error('Worktree root must be outside target checkouts');
    if (dirname(cursor) === cursor) break;
  }
}

async function prepareExisting(repo: TargetRepoConfig, root: string, key: string, branch: string, base: string, reset: boolean): Promise<void> {
  const entries = await list(repo);
  checkPlacement(root, entries);
  const destination = join(root, key);
  const match = entries.find((entry) => entry.ref === `${BRANCH_REF}${branch}`);
  if (match && (!reset || managedKey(match, root) !== key || entries[0] === match)) {
    throw new Error(`Branch already checked out: ${branch}`);
  }
  if (reset) await resetBranch(repo, branch, base);
  if (match) await removeRegistered(repo, match);
  await ensureUnoccupied(destination);
}

// Serialize mutations for a target repository. Run orphan cleanup at startup before admitting new work.
export async function createWorktree(repo: TargetRepoConfig, candidate: UpgradeCandidate, options: WorktreeOptions = {}): Promise<ManagedWorktree> {
  const key = upgradeKey(repo.id, candidate.packageName, candidate.targetVersion);
  if (candidate.repoId !== repo.id || candidate.idempotencyKey !== key) throw new Error('Candidate does not match the repository or upgrade key');
  const branchName = `${BRANCH_PREFIX}${key.slice(4)}`;
  const base = await verifyBase(repo);
  const requestedRoot = options.worktreeRoot ?? defaultRoot;
  const root = await resolveRoot(requestedRoot);
  checkPlacement(root, await list(repo));
  const worktreePath = join(root, key);
  const reset = options.resetIfExists === true;
  const acquired = await acquireLease(root, key, reset);
  try {
    await prepareExisting(repo, root, key, branchName, base, reset);
    requireSuccess(await git(repo, ['worktree', 'add', reset ? '-B' : '-b', branchName, '--', worktreePath, base]), 'worktree add');
    return { worktreePath, branchName };
  } catch (error) {
    if (acquired) await dropLease(root, key);
    throw error;
  }
}

export async function removeWorktree(repo: TargetRepoConfig, worktreePath: string, branchName?: string, worktreeRoot = defaultRoot): Promise<void> {
  const root = await resolveRoot(worktreeRoot);
  const [, ...linked] = await list(repo);
  const entry = linked.find((item) => pathKey(item.path) === pathKey(worktreePath));
  const key = entry && managedKey(entry, root);
  if (!entry || !key || (branchName !== undefined && entry.ref !== `${BRANCH_REF}${branchName}`)) {
    throw new Error('Refusing to remove an unrecognized worktree or mismatched branch');
  }
  const owner = await leaseOwner(root, key);
  if (owner !== undefined && owner !== process.pid) throw new Error('Worktree has a live owner');
  if (branchName) await resetBranch(repo, branchName, await verifyBase(repo));
  await removeRegistered(repo, entry);
  await dropLease(root, key);
  if (branchName) requireSuccess(await git(repo, ['branch', '-D', '--', branchName]), 'branch delete');
  await prune(repo);
}

async function inspectOrphan(repo: TargetRepoConfig, root: string, entry: WorktreeEntry, key: string, summary: CleanupSummary): Promise<void> {
  if (entry.locked || await leaseOwner(root, key) !== undefined) {
    summary.skipped.push(entry.path);
    return;
  }
  // Do not force-remove dirty orphaned work. An operator can retain it or explicitly reset it.
  const result = await git(repo, ['worktree', 'remove', '--', entry.path]);
  requireSuccess(result, 'worktree remove (orphan)');
  await dropLease(root, key);
  summary.removed.push(entry.path);
}

export async function cleanupStaleWorktrees(repo: TargetRepoConfig, worktreeRoot = defaultRoot): Promise<CleanupSummary> {
  const root = await resolveRoot(worktreeRoot);
  const summary: CleanupSummary = { removed: [], skipped: [], failed: [], pruned: false };
  const [, ...linked] = await list(repo);
  for (const entry of linked) {
    const key = managedKey(entry, root);
    if (!key) continue;
    try {
      await inspectOrphan(repo, root, entry, key, summary);
    } catch (error) {
      summary.failed.push({ worktreePath: entry.path, reason: error instanceof Error ? error.message : 'Unknown cleanup error' });
    }
  }
  await prune(repo);
  return { ...summary, pruned: true };
}
