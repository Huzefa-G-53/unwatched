import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';

export async function stateEntry(path: string) {
  return lstat(path).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  });
}

export async function stateDirectory(path: string, create = false): Promise<string> {
  if (path.split(/[/\\]/).includes('..')) throw new Error('State path contains traversal');
  const absolute = resolve(path);
  const parent = dirname(absolute);
  if (parent !== absolute) await stateDirectory(parent, create);
  if (create && !await stateEntry(absolute)) await mkdir(absolute, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  });
  const entry = await lstat(absolute);
  if (!entry.isDirectory() || entry.isSymbolicLink() || relative(absolute, await realpath(absolute))) throw new Error('Redirected state directory');
  return absolute;
}

export async function stateFile(path: string) {
  const entry = await stateEntry(path);
  if (entry && (!entry.isFile() || entry.nlink !== 1 || relative(path, await realpath(path)))) throw new Error('Redirected state file');
  return entry;
}

export async function checkStoreFiles(file: string, sidecars: readonly string[] = []): Promise<void> {
  await stateDirectory(dirname(file));
  for (const path of [file, ...sidecars]) await stateFile(path);
  const lock = `${file}.lock`;
  const entry = await stateEntry(lock);
  if (entry) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Redirected state lock');
    const owner = join(lock, 'owner.json');
    const ownerEntry = await stateEntry(owner);
    if (ownerEntry && (!ownerEntry.isFile() || ownerEntry.nlink !== 1)) throw new Error('Redirected state lock owner');
  }
}

export async function atomicStateWrite(path: string, content: string): Promise<void> {
  const temporary = join(dirname(path), `.pending-${randomUUID()}`);
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(content, 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await stateFile(path);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

export function assertStateContainsNoCredentials(text: string, extra: readonly (string | undefined)[] = []): void {
  for (const secret of [...extra, process.env.GITHUB_TOKEN, process.env.SONAR_TOKEN, process.env.NIGHTSHIFT_LLM_API_KEY, process.env.OPENAI_API_KEY, process.env.OMNIROUTE_API_KEY]) {
    if (secret && text.includes(JSON.stringify(secret).slice(1, -1))) throw new Error('Unsafe state payload');
  }
}
