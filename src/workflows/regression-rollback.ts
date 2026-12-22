import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isCommit, isSafeRelativePath } from '../agents/analyst-safety.js';
import { checkoutFingerprint, engineerGit, probeIntact, untrackedFiles } from '../agents/engineer-audit.js';
import { EngineerCheckpointError } from '../agents/migration-engineer.js';
import type { EngineeringInput } from '../agents/migration-engineer.js';
import { parseProcessIdentity, processLiveness, recordedPid } from '../engine/process-identity.js';
import { windowsJobStopped } from '../engine/windows-job.js';
import { previewTree } from './pr-lifecycle-git.js';

export async function assertInterruptedWriterGone(marker: Record<string, unknown>,
  confirmWriterTreeStopped?: (ownerPid: number, childPid: number) => Promise<boolean>): Promise<void> {
  const { ownerPid, childPid } = marker;
  if (!recordedPid(ownerPid) || !recordedPid(childPid) || ownerPid === childPid ||
    await processLiveness(ownerPid, parseProcessIdentity(marker)) === 'alive') throw new EngineerCheckpointError(true);
  if (marker.windowsJob !== undefined) {
    if (await windowsJobStopped(marker.windowsJob, ownerPid, childPid, marker.processStartTime)) return;
  }
  const child = await processLiveness(childPid, parseProcessIdentity({
    recordedUptimeSec: marker.childRecordedUptimeSec, processStartTime: marker.childProcessStartTime,
  }));
  if (child === 'rebooted') return;
  if (marker.windowsJob !== undefined) throw new EngineerCheckpointError(true);
  if (child === 'alive') throw new EngineerCheckpointError(true);
  if (process.platform === 'win32' || child === 'reused') {
    // A dead launcher is not proof that descendants stopped. Never signal a reused PID.
    if (await confirmWriterTreeStopped?.(ownerPid, childPid) === true) return;
    throw new EngineerCheckpointError(true);
  }
  // A missing POSIX group leader may still have children.
  try { process.kill(-childPid, 0); }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return;
  }
  throw new EngineerCheckpointError(true);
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
