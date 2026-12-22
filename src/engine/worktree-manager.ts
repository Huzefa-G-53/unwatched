import { lstat, mkdir, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, normalize, resolve } from 'node:path';
import { ExecutionStopped } from '../execution-budget.js';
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

function git(repo: TargetRepoConfig, args: readonly string[], maxOutputBytes?: number): Promise<ProcessResult> {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))), LC_ALL: 'C' };
  return runCommand('git', ['-C', resolve(repo.localPath), '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: resolve(repo.localPath), env, ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }),
  });
}

function requireSuccess(result: ProcessResult, action: string): void {
  if (result.exitCode === 0 && !result.timedOut) return;
  const detail = result.timedOut ? 'timed out' : result.stderr.trim() || `exit ${result.exitCode}`;
  throw new Error(`git ${action}: ${detail}`);
}

async function list(repo: TargetRepoConfig, pinned = false): Promise<WorktreeEntry[]> {
  const result = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
  if (pinned) requirePinnedGit(result);
  else requireSuccess(result, 'worktree list');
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

export const worktreeFailureMessages = {
  PATH_LENGTH: 'Windows path budget or Git administrative path exceeded. For new runs, use a shorter configuration directory or target checkout path; keep the original paths for a saved run.',
  BRANCH_CONFLICT: 'The upgrade branch already exists. Inspect its ownership and registrations before resuming.',
  OWNERSHIP_MISMATCH: 'The checkout owner does not match this run. Do not reuse or remove the checkout.',
  REGISTRATION_CONFLICT: 'The checkout path or branch has a conflicting or locked Git worktree registration. Inspect the registrations before resuming.',
  ACCESS_OR_LOCK: 'Git or the filesystem denied access or reported a lock. Check permissions and active processes before resuming.',
  GIT_EXECUTION_FAILED: 'Git could not complete checkout acquisition. Check the local Git installation and target repository before resuming.',
  PARTIAL_CREATION: 'Checkout creation was not confirmed. Inspect the saved owner marker, local branch and Git registrations; do not remove them until ownership and writer termination are verified.',
  CHECKOUT_STATE_UNCERTAIN: 'The saved checkout could not be verified. Inspect the local checkout and run state before resuming.',
} as const;
export type WorktreeFailure = keyof typeof worktreeFailureMessages;

class WorktreeAcquisitionError extends Error {
  constructor(readonly reason: WorktreeFailure) { super(worktreeFailureMessages[reason]); }
}

export const isWorktreeFailure = (value: unknown): value is WorktreeFailure =>
  typeof value === 'string' && Object.hasOwn(worktreeFailureMessages, value);

export function worktreeFailure(error: unknown): WorktreeFailure {
  if (error instanceof WorktreeAcquisitionError) return error.reason;
  if (hasCode(error, 'ENAMETOOLONG')) return 'PATH_LENGTH';
  if (['EACCES', 'EPERM', 'EBUSY', 'ETXTBSY'].some(code => hasCode(error, code))) return 'ACCESS_OR_LOCK';
  if (error instanceof Error && 'syscall' in error && error.syscall === 'spawn git') return 'GIT_EXECUTION_FAILED';
  return 'CHECKOUT_STATE_UNCERTAIN';
}

function requirePinnedGit(result: ProcessResult) {
  if (result.exitCode === 0 && !result.timedOut) return;
  // Match fixed Git diagnostics only. No command output is copied into the error or receipts.
  const stderr = result.stderr.slice(0, 16_384);
  const reason = result.timedOut || result.exitCode === null ? 'CHECKOUT_STATE_UNCERTAIN'
    : /GIT_DIR.{0,16}too (?:big|long)|filename too long|file name too long|path too long/i.test(stderr) ? 'PATH_LENGTH'
    : /already checked out|already used by worktree|registered worktree|already registered/i.test(stderr) ? 'REGISTRATION_CONFLICT'
    : /branch named .{1,512} already exists/i.test(stderr) ? 'BRANCH_CONFLICT'
    : /permission denied|access (?:is )?denied|cannot lock|unable to (?:create|unlink).{0,512}\.lock|sharing violation/i.test(stderr) ? 'ACCESS_OR_LOCK'
    : 'GIT_EXECUTION_FAILED';
  throw new WorktreeAcquisitionError(reason);
}

export interface PinnedWorktreeInput {
  repo: TargetRepoConfig;
  candidate: UpgradeCandidate;
  worktreeRoot: string;
  baseRef: string;
  /** Durable run binding; unlike a PID this can be checked after a restart. */
  owner: string;
  /** Absent for legacy checkpoints, which retain their original descriptive path. */
  layout?: 'compact-v1';
}

export function pinnedWorktreePath(input: PinnedWorktreeInput): string {
  return resolve(input.worktreeRoot, input.layout === 'compact-v1' ? `w-${input.owner.slice(0, 24)}` : input.candidate.idempotencyKey);
}

async function checkWindowsCheckoutBudget(repo: TargetRepoConfig, worktreePath: string, ref: string, base: string) {
  if (process.platform !== 'win32') return;
  const common = await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  requirePinnedGit(common);
  const admin = resolve(repo.localPath, common.stdout.trimEnd());
  // Include Git's own worktree metadata, possible basename disambiguation and branch lock.
  const paths = [join(worktreePath, '.git'), join(admin, 'worktrees', `${basename(worktreePath)}999999`, 'logs', 'HEAD.lock'),
    join(admin, `${ref}.lock`)];
  const check = (path: string) => {
    if (path.length >= 260) throw new WorktreeAcquisitionError('PATH_LENGTH');
  };
  paths.forEach(check);
  const tree = await git(repo, ['ls-tree', '-r', '-t', '-z', '--name-only', base, '--']);
  requirePinnedGit(tree);
  for (const name of tree.stdout.split('\0')) if (name) check(join(worktreePath, name));
  // Passing this conservative check is not a guarantee (Git internals and installed dependencies can use other paths).
}

async function pinnedLocation(input: PinnedWorktreeInput, cleanup = false) {
  const { repo, candidate, baseRef, owner } = input;
  const key = upgradeKey(repo.id, candidate.packageName, candidate.targetVersion);
  if (key !== candidate.idempotencyKey || repo.id !== candidate.repoId || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseRef) || !/^[a-f0-9]{64}$/.test(owner)) {
    throw new Error('Invalid pinned worktree identity');
  }
  const entries = await list(repo, true);
  checkPlacement(await resolveRoot(input.worktreeRoot), entries);
  const root = await stateDirectory(input.worktreeRoot, true);
  const worktreePath = pinnedWorktreePath({ ...input, worktreeRoot: root });
  const branchName = `${BRANCH_PREFIX}${key.slice(4)}`;
  const ref = `${BRANCH_REF}${branchName}`;
  const match = entries.find(entry => pathKey(entry.path) === pathKey(worktreePath));
  const foreignBranch = entries.some(entry => entry !== match && entry.ref === ref);
  if (!cleanup && foreignBranch) throw new WorktreeAcquisitionError('REGISTRATION_CONFLICT');
  if (match && (match.ref !== ref || match.bare || match.locked || match === entries[0])) {
    throw new WorktreeAcquisitionError('REGISTRATION_CONFLICT');
  }
  return { worktreePath, branchName, ref, match, foreignBranch, marker: `${worktreePath}.owner` };
}

async function hasPinnedOwner(location: Awaited<ReturnType<typeof pinnedLocation>>, owner: string): Promise<boolean> {
  const entry = await stateEntry(location.marker);
  if (!entry) return false;
  if (!entry.isFile() || entry.nlink !== 1 || entry.size !== owner.length ||
    !await stateFile(location.marker) || await readFile(location.marker, 'utf8') !== owner) {
    throw new WorktreeAcquisitionError('OWNERSHIP_MISMATCH');
  }
  return true;
}

export async function acquirePinnedWorktree(input: PinnedWorktreeInput, resumeOnly = false): Promise<ManagedWorktree> {
  try {
    const { repo, baseRef, owner } = input;
    const location = await pinnedLocation(input);
    const { worktreePath, branchName, ref, match, marker } = location;
    const approved = await hasPinnedOwner(location, owner);
    if (match && !approved) throw new WorktreeAcquisitionError('OWNERSHIP_MISMATCH');
    if (resumeOnly) {
      if (!match || !approved) throw new WorktreeAcquisitionError(approved ? 'PARTIAL_CREATION' : 'CHECKOUT_STATE_UNCERTAIN');
      await stateDirectory(worktreePath);
      if (!await stateFile(join(worktreePath, '.git'))) throw new WorktreeAcquisitionError('CHECKOUT_STATE_UNCERTAIN');
    } else {
      // A marker without a proven WORKTREE_READY may cover a Git process or a partially applied checkout.
      if (approved) throw new WorktreeAcquisitionError('PARTIAL_CREATION');
      if (await stateEntry(worktreePath)) throw new WorktreeAcquisitionError('REGISTRATION_CONFLICT');
      const tip = await git(repo, ['show-ref', '--verify', '--quiet', '--', ref]);
      if (tip.exitCode === 0 && !tip.timedOut) throw new WorktreeAcquisitionError('BRANCH_CONFLICT');
      if (tip.exitCode !== 1 || tip.timedOut) requirePinnedGit(tip);
      const base = await git(repo, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
      requirePinnedGit(base);
      if (base.stdout.trim() !== baseRef) throw new WorktreeAcquisitionError('CHECKOUT_STATE_UNCERTAIN');
      await checkWindowsCheckoutBudget(repo, worktreePath, ref, baseRef);
      const handle = await open(marker, 'wx', 0o600).catch((error: unknown) => {
        if (hasCode(error, 'EEXIST')) throw new WorktreeAcquisitionError('OWNERSHIP_MISMATCH');
        throw error;
      });
      try { await handle.writeFile(owner); await handle.sync(); }
      finally { await handle.close(); }
      requirePinnedGit(await git(repo, ['worktree', 'add', '-b', branchName, '--', worktreePath, baseRef], 16_384));
    }
    return { worktreePath, branchName };
  } catch (error) {
    if (error instanceof ExecutionStopped || error instanceof WorktreeAcquisitionError) throw error;
    throw new WorktreeAcquisitionError(worktreeFailure(error));
  }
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
  // The compact basename already carries the run's token; the full owner still gates all cleanup.
  const retiredPath = `${location.worktreePath}${input.layout === 'compact-v1' ? '.retired' : `.cleanup-${input.owner}`}`;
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
