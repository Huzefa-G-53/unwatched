import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isCommit, isSafeRelativePath } from '../agents/analyst-safety.js';
import { checkoutFingerprint, engineerGit, probeIntact, untrackedFiles } from '../agents/engineer-audit.js';
import { EngineerCheckpointError } from '../agents/migration-engineer.js';
import type { EngineeringInput } from '../agents/migration-engineer.js';
import { terminateProcessTree } from '../engine/process-tree.js';
import { previewTree } from './pr-lifecycle-git.js';

export function recordedPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 1 && value <= 0x7fffffff;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ESRCH'); }
}

export async function stopInterruptedWriter(owner: unknown, child: unknown): Promise<void> {
  if (!recordedPid(owner) || !recordedPid(child) || owner === child || child === process.pid || alive(owner)) {
    throw new EngineerCheckpointError(true);
  }
  if ((process.platform !== 'win32' || alive(child)) && !await terminateProcessTree(child)) throw new EngineerCheckpointError(true);
  if (alive(child)) throw new EngineerCheckpointError(true);
}

async function restoreFiles(cwd: string, tree: string, paths: readonly string[], input: EngineeringInput) {
  const allowed = new Set(input.migrationPlan.affectedFiles);
  for (const file of paths) {
    if (!isSafeRelativePath(file) || !allowed.has(file) || file === input.probeManifest?.probeFilePath) throw new EngineerCheckpointError(true);
    const location = join(cwd, file);
    const entry = await lstat(location);
    if (!entry.isFile() || entry.nlink !== 1 || relative(location, await realpath(location))) throw new EngineerCheckpointError(true);
    const saved = await engineerGit(cwd, 'ls-tree', tree, '--', `:(literal)${file}`);
    if (!saved.startsWith('100644 blob ') && !saved.startsWith('100755 blob ')) throw new EngineerCheckpointError(true);
  }
  if (paths.length) await engineerGit(cwd, 'restore', `--source=${tree}`, '--worktree', '--', ...paths.map(file => `:(literal)${file}`));
}

export async function restoreRegressionSnapshot(cwd: string, directory: string, input: EngineeringInput,
  marker: Record<string, unknown>, expected: string): Promise<void> {
  const { head, indexTree, worktreeTree, fingerprint } = marker;
  if (head !== input.baseRef || fingerprint !== expected || typeof indexTree !== 'string' || !isCommit(indexTree)
    || typeof worktreeTree !== 'string' || !isCommit(worktreeTree) || !await probeIntact(cwd, input.probeManifest)) {
    throw new EngineerCheckpointError(true);
  }
  const currentHead = (await engineerGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
  const currentIndex = (await engineerGit(cwd, 'write-tree')).trim();
  if (currentHead !== head || currentIndex !== indexTree || (await untrackedFiles(cwd, input.probeManifest)).length) {
    throw new EngineerCheckpointError(true);
  }
  const currentTree = await previewTree(cwd, directory, input.probeManifest);
  const changed = (await engineerGit(cwd, 'diff', '--name-only', '--no-renames', '-z', worktreeTree, currentTree, '--')).split('\0').filter(Boolean);
  await restoreFiles(cwd, worktreeTree, changed, input);
  if (await checkoutFingerprint(cwd, input.probeManifest) !== expected) throw new EngineerCheckpointError(true);
}
