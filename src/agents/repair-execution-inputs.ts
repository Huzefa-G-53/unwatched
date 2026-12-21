import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { isMissing } from './analyst-safety.js';

/** An unreadable or redirected dependency tree is not eligible for replay. */
export async function installedDependencyFingerprint(cwd: string): Promise<string | undefined> {
  const root = join(cwd, 'node_modules');
  const hash = createHash('sha256');
  async function walk(path: string, name: string): Promise<void> {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error('Redirected dependency input');
    hash.update(JSON.stringify([name, stat.mode, stat.size]));
    if (stat.isDirectory()) {
      for (const child of (await readdir(path)).sort()) await walk(join(path, child), child);
      hash.update('\0');
    } else if (stat.isFile()) {
      const content = createHash('sha256');
      for await (const chunk of createReadStream(path)) content.update(chunk);
      hash.update(content.digest());
    } else throw new Error('Unsupported dependency input');
  }
  try {
    const entry = await lstat(root).catch((error: unknown) => { if (!isMissing(error)) throw error; });
    if (!entry) return 'absent';
    if (!entry.isDirectory()) return undefined;
    await walk(root, 'node_modules');
    return hash.digest('hex');
  } catch { return undefined; }
}
