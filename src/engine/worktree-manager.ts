import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { atomicStateWrite, stateDirectory, stateEntry, stateFile } from '../integrations/state-files.js';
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
  if (entry.locked || await stateEntry(join(root, `${key}.owner`)) || await leaseOwner(root, key) !== undefined) {
    summary.skipped.push(entry.path);
    return;
  }
  // Do not follow redirected or missing checkouts, or force-remove dirty orphans.
  await stateDirectory(entry.path);
  const result = await git(repo, ['worktree', 'remove', '--', entry.path]);
  requireSuccess(result, 'worktree remove (orphan)');
  await dropLease(root, key);
  summary.removed.push(entry.path);
}

export async function cleanupStaleWorktrees(repo: TargetRepoConfig, worktreeRoot = defaultRoot, pruneMissing = true): Promise<CleanupSummary> {
  const root = await resolveRoot(worktreeRoot);
  const summary: CleanupSummary = { removed: [], skipped: [], failed: [], pruned: false };
  const [, ...linked] = await list(repo);
  for (const entry of linked) {
    const parent = dirname(entry.path);
    const nested = pathKey(dirname(parent)) === pathKey(root) && /^[a-f0-9]{64}$/.test(basename(parent));
    const managedRoot = nested ? parent : root;
    const key = managedKey(entry, managedRoot);
    if (!key) continue;
    try {
      await stateDirectory(managedRoot);
      await inspectOrphan(repo, managedRoot, entry, key, summary);
    } catch (error) {
      summary.failed.push({ worktreePath: entry.path, reason: error instanceof Error ? error.message : 'Unknown cleanup error' });
    }
  }
  if (pruneMissing) await prune(repo);
  return { ...summary, pruned: pruneMissing };
}

export interface PinnedWorktreeInput {
  repo: TargetRepoConfig;
  candidate: UpgradeCandidate;
  worktreeRoot: string;
  baseRef: string;
  /** Durable run binding; unlike a PID this can be checked after a restart. */
  owner: string;
}

async function pinnedLocation(input: PinnedWorktreeInput, cleanup = false) {
  const { repo, candidate, baseRef, owner } = input;
  const key = upgradeKey(repo.id, candidate.packageName, candidate.targetVersion);
  if (key !== candidate.idempotencyKey || repo.id !== candidate.repoId || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseRef) || !/^[a-f0-9]{64}$/.test(owner)) {
    throw new Error('Invalid pinned worktree identity');
  }
  const entries = await list(repo);
  checkPlacement(await resolveRoot(input.worktreeRoot), entries);
  const root = await stateDirectory(input.worktreeRoot, true);
  const worktreePath = join(root, key);
  const branchName = `${BRANCH_PREFIX}${key.slice(4)}`;
  const ref = `${BRANCH_REF}${branchName}`;
  const match = entries.find(entry => pathKey(entry.path) === pathKey(worktreePath));
  const foreignBranch = entries.some(entry => entry !== match && entry.ref === ref);
  if (!cleanup && foreignBranch) throw new Error('Upgrade branch is checked out elsewhere');
  if (match && (match.ref !== ref || pathKey(match.path) !== pathKey(worktreePath) || match.bare || match.locked || match === entries[0])) {
    throw new Error('Conflicting worktree registration');
  }
  return { worktreePath, branchName, ref, match, foreignBranch, marker: join(root, `${key}.owner`) };
}

async function hasPinnedOwner(location: Awaited<ReturnType<typeof pinnedLocation>>, owner: string): Promise<boolean> {
  if (!await stateFile(location.marker)) return false;
  if (await readFile(location.marker, 'utf8') !== owner) throw new Error('Worktree owner differs from durable run');
  return true;
}

export async function acquirePinnedWorktree(input: PinnedWorktreeInput, resumeOnly = false): Promise<ManagedWorktree> {
  const { repo, baseRef, owner } = input;
  const { worktreePath, branchName, match, marker, ...refs } = await pinnedLocation(input);
  const approved = await hasPinnedOwner({ worktreePath, branchName, match, marker, ...refs }, owner);
  if (match) {
    if (!approved) throw new Error('Worktree ownership could not be verified');
    await stateDirectory(worktreePath);
    if (!await stateFile(join(worktreePath, '.git'))) throw new Error('Missing linked worktree metadata');
  } else {
    if (approved || resumeOnly) throw new Error('Worktree creation is uncertain');
    await ensureUnoccupied(worktreePath);
    const base = await git(repo, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
    requireSuccess(base, 'verify pinned commit');
    if (base.stdout.trim() !== baseRef) throw new Error('Invalid pinned commit');
    const handle = await open(marker, 'wx', 0o600);
    try { await handle.writeFile(owner); await handle.sync(); }
    finally { await handle.close(); }
    requireSuccess(await git(repo, ['worktree', 'add', '-b', branchName, '--', worktreePath, baseRef]), 'add pinned worktree');
  }
  return { worktreePath, branchName };
}

async function cleanupIdentity(path: string): Promise<string> {
  await stateDirectory(path);
  const { dev, ino, birthtimeNs } = await lstat(path, { bigint: true });
  if (!ino) throw new Error('Worktree directory identity is unavailable');
  return `${dev}:${ino}:${birthtimeNs}`;
}

export async function removePinnedWorktree(input: PinnedWorktreeInput, expectedHead: string, verify: (path: string) => Promise<boolean>): Promise<void> {
  const location = await pinnedLocation(input, true);
  const owned = await hasPinnedOwner(location, input.owner);
  if (owned && location.foreignBranch) throw new Error('Upgrade branch is checked out elsewhere');
  const retiredPath = `${location.worktreePath}.cleanup-${input.owner}`;
  const receipt = `${retiredPath}.identity`;
  const hasReceipt = await stateFile(receipt);
  if (hasReceipt && !owned) throw new Error('Worktree cleanup receipt has no verified owner');
  const live = await stateEntry(location.worktreePath);
  const retired = await stateEntry(retiredPath);
  if (retired && (!owned || live)) throw new Error('Conflicting worktree cleanup directory');
  if (location.match || retired) {
    if (!owned) throw new Error('Worktree ownership could not be verified');
    const revision = await git(input.repo, ['rev-parse', '--verify', '--end-of-options', location.ref]);
    requireSuccess(revision, 'verify cleanup branch');
    if (revision.stdout.trim() !== expectedHead) throw new Error('Worktree branch drift before cleanup');
    if (live && location.match) {
      const identity = await cleanupIdentity(location.worktreePath);
      if (!await verify(location.worktreePath) || identity !== await cleanupIdentity(location.worktreePath)) {
        throw new Error('Worktree drift before cleanup');
      }
      // Retire the verified checkout atomically before deleting any files. A retry
      // can finish deleting the retired directory without inspecting a partial checkout.
      await atomicStateWrite(receipt, identity);
      await rename(location.worktreePath, retiredPath);
    }
    if (retired || live) {
      if (!await stateFile(receipt) || await readFile(receipt, 'utf8') !== await cleanupIdentity(retiredPath)) {
        throw new Error('Retired worktree identity could not be verified');
      }
      await rm(retiredPath, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
    }
    if (location.match) {
      requireSuccess(await git(input.repo, ['worktree', 'remove', '--', location.worktreePath]), 'remove missing worktree registration');
    }
  } else if (live) throw new Error('Unregistered worktree remains');
  if (!owned) return;
  const tip = await git(input.repo, ['show-ref', '--verify', '--quiet', '--', location.ref]);
  if (tip.exitCode !== 1 || tip.timedOut) {
    requireSuccess(tip, 'show pinned branch');
    requireSuccess(await git(input.repo, ['update-ref', '-d', location.ref, expectedHead]), 'delete verified pinned branch');
  }
  if (await stateFile(receipt)) await unlink(receipt);
  await unlink(location.marker);
}
