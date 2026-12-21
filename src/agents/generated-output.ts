import { lstat, opendir, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isMissing } from './analyst-safety.js';

const nycOutput = '.nyc_output';
const existingOutputRoots = ['dist', 'build', 'coverage'];
const existingOutputPathspecs = existingOutputRoots.map(root => `${root}/`);
const outputRoots = [...existingOutputRoots, nycOutput];
export const generatedOutputPathspecs = outputRoots.map(root => `${root}/`);
const nycReport = /^\.nyc_output\/(?:processinfo\/index\.json|(?:processinfo\/)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json)$/;

export function isGeneratedOutput(path: string): boolean {
  return existingOutputPathspecs.some(prefix => path.startsWith(prefix)) || nycReport.exec(path)?.[0] === path;
}

export class UnsafeGeneratedOutputError extends Error {
  constructor() { super('Generated output contains a redirected, hardlinked, or non-regular entry'); }
}

export class GeneratedOutputBudgetExceededError extends Error {
  constructor() { super('Generated output inspection exceeded its entry budget'); }
}

async function verifyDirectory(directory: string, visit: () => void): Promise<void> {
  for await (const child of await opendir(directory)) {
    visit();
    const path = join(directory, child.name);
    const entry = await lstat(path);
    if ((!entry.isDirectory() && (!entry.isFile() || entry.nlink !== 1)) || relative(path, await realpath(path))) {
      throw new UnsafeGeneratedOutputError();
    }
    if (entry.isDirectory()) await verifyDirectory(path, visit);
  }
}

async function verifyOutputRoot(directory: string, visit: () => void): Promise<void> {
  const entry = await lstat(directory).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  // A regular file at the directory name is not exempt from Git auditing.
  if (!entry || entry.isFile()) return;
  if (!entry.isDirectory() || relative(directory, await realpath(directory))) throw new UnsafeGeneratedOutputError();
  // Git can traverse directory junctions on Windows and omit them entirely when empty.
  await verifyDirectory(directory, visit);
}

// The optional budget counts entries across all roots; an incomplete scan is not a safe result.
export async function assertSafeGeneratedOutput(cwd: string, maxEntries?: number): Promise<void> {
  if (maxEntries !== undefined && (!Number.isSafeInteger(maxEntries) || maxEntries < 0)) throw new RangeError('Invalid generated output entry budget');
  let remaining = maxEntries ?? Infinity;
  const visit = () => {
    if (remaining === 0) throw new GeneratedOutputBudgetExceededError();
    remaining -= 1;
  };
  const root = await realpath(cwd);
  for (const name of outputRoots) await verifyOutputRoot(join(root, name), visit);
}
