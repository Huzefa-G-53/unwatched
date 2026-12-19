import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep, win32 } from 'node:path';
import { parseProbeManifest } from '../contracts/schemas.js';
import type { ProbeManifest } from '../contracts/schemas.js';

export interface ProbeLockResult {
  valid: boolean;
  expectedSha256: string;
  actualSha256: string | null;
  reason?: string;
}

const probeDirectory = '.nightshift/probes';

function isInside(directory: string, file: string): boolean {
  const suffix = relative(directory, file);
  return suffix !== '' && suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

function lexicalProbePath(worktree: string, input: string): string {
  const path = input.replaceAll('\\', '/');
  const parts = path.split('/');
  if (parts.includes('..') || path.includes('\0') || path.length === 0) {
    throw new Error('Invalid probe path');
  }
  if (win32.isAbsolute(path) && !isAbsolute(path)) throw new Error('Probe path is outside the probes directory');
  if (parts.some((part, index) => part.includes(':') && !(index === 0 && isAbsolute(path) && /^[a-z]:$/i.test(part)))) {
    throw new Error('Invalid probe path');
  }
  const base = join(worktree, probeDirectory);
  const cleaned = path.startsWith('./') ? path.slice(2) : path;
  const origin = cleaned.toLowerCase().startsWith(`${probeDirectory}/`) ? worktree : base;
  const file = resolve(origin, cleaned);
  if (!isInside(base, file)) throw new Error('Probe path is outside the probes directory');
  return file;
}

export function resolveSafeProbePath(worktreePath: string, probeFilePath: string): string {
  const worktree = resolve(worktreePath);
  const file = lexicalProbePath(worktree, probeFilePath);
  const base = join(worktree, probeDirectory);
  const expectedBase = join(realpathSync.native(worktree), probeDirectory);
  const actualBase = realpathSync.native(base);
  if (relative(expectedBase, actualBase) !== '') throw new Error('Probe directory is redirected');
  const actualFile = realpathSync.native(file);
  if (!isInside(actualBase, actualFile)) throw new Error('Probe symlink escapes the probes directory');
  return actualFile;
}

// The caller must stop mutations of the checkout while verifying or running the locked probe.
export async function hashProbeFile(worktreePath: string, probeFilePath: string): Promise<string> {
  const file = resolveSafeProbePath(worktreePath, probeFilePath);
  if (!(await stat(file)).isFile()) throw new Error('Probe path must refer to a regular file');
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

export async function createLockedProbeManifest(
  worktreePath: string, idempotencyKey: string, probeFilePath: string, testCaseNames: string[],
): Promise<ProbeManifest> {
  const worktree = resolve(worktreePath);
  const file = lexicalProbePath(worktree, probeFilePath);
  // Keep the original entry, not the symlink target, so verification rechecks it.
  const storedPath = relative(worktree, file).split(sep).join('/');
  const probeSha256 = await hashProbeFile(worktree, storedPath);
  return parseProbeManifest({ idempotencyKey, probeFilePath: storedPath, probeSha256, testCaseNames }, 'probeManifest');
}

export async function verifyProbeLock(worktreePath: string, manifest: ProbeManifest): Promise<ProbeLockResult> {
  const expectedSha256 = manifest.probeSha256;
  try {
    const { probeFilePath } = parseProbeManifest(manifest, 'probeManifest');
    const actualSha256 = await hashProbeFile(worktreePath, probeFilePath);
    return actualSha256 === expectedSha256
      ? { valid: true, expectedSha256, actualSha256 }
      : { valid: false, expectedSha256, actualSha256, reason: 'Probe SHA-256 does not match the lock' };
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ENOENT';
    const reason = missing ? 'Probe file is missing' : 'Probe path, file, or manifest could not be verified';
    return { valid: false, expectedSha256, actualSha256: null, reason };
  }
}
