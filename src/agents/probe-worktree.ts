import { lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { resolveSafeProbePath } from '../engine/probe-lock.js';
import { runCommand, sanitizeChildEnv } from '../engine/process-runner.js';
import { localRunnerEntry } from '../engine/stage-command.js';
import type { CommandArgs } from '../engine/stage-command.js';
import { mochaProbeProgram } from '../engine/mocha-probe.js';
import type { TestRunner } from './analyst-context.js';
import { MigrationAnalystError } from './analyst-errors.js';
import { isCommit, isMissing, sha256 } from './analyst-safety.js';

export { localRunnerEntry } from '../engine/stage-command.js';

const probeDirectory = '.nightshift/probes';
const localRunners = {
  vitest: ['run'],
  jest: ['--runInBand', '--runTestsByPath'],
} as const;

export async function probeCommand(root: string, runner: Exclude<TestRunner, 'unknown'>, path: string): Promise<CommandArgs> {
  if (runner === 'node-test') return [process.execPath, '--test', '--test-reporter=tap', path];
  try {
    if (runner === 'mocha') return [process.execPath, '-e', mochaProbeProgram, await localRunnerEntry(root, 'mocha-probe'), path];
    return [process.execPath, await localRunnerEntry(root, runner), ...localRunners[runner], path];
  } catch { throw new MigrationAnalystError('PROBE_SETUP'); }
}

async function git(root: string, args: readonly string[]): Promise<string> {
  const env = sanitizeChildEnv(Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name))));
  const result = await runCommand('git', ['--no-optional-locks', ...args], { cwd: root, env });
  if (result.exitCode !== 0 || result.timedOut) throw new Error();
  return result.stdout;
}

export async function assertPinnedBaseline(root: string, commit: string): Promise<Set<string>> {
  try {
    if (!isCommit(commit)) throw new Error();
    const top = (await git(root, ['rev-parse', '--show-toplevel'])).trimEnd();
    if (relative(await realpath(root), await realpath(top)) !== '') throw new Error();
    if ((await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim() !== commit) throw new Error();
    if (await git(root, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--untracked-files=no', '--ignore-submodules=none'])) throw new Error();
    // With these flags Git can report a tracked file as clean without checking its contents.
    const flags = await git(root, ['ls-files', '-v', '-z']);
    const tracked = flags.split('\0').filter(Boolean);
    if (tracked.some((entry) => /^[a-zS] /.test(entry))) throw new Error();
    return new Set(tracked.map((entry) => entry.slice(2)));
  } catch { throw new MigrationAnalystError('BASELINE_CHANGED'); }
}

async function verifyDirectories(root: string, create: boolean): Promise<void> {
  for (const part of ['.nightshift', probeDirectory]) {
    const directory = join(root, part);
    if (create) {
      await mkdir(directory).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      });
    }
    const entry = await lstat(directory);
    if (!entry.isDirectory() || entry.isSymbolicLink() || relative(directory, await realpath(directory)) !== '') throw new Error();
  }
}

type Identity = { dev: bigint; ino: bigint; birthtimeNs: bigint };
function fileIdentity(entry: Identity): string {
  return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
}

type RecordReservation = (identity: string, digest: string) => Promise<void>;

export class ReservedProbe {
  private identity?: string;
  private digest?: string;
  private constructor(private readonly root: string, readonly path: string) {}

  static async create(root: string, path: string, code: string, record?: RecordReservation): Promise<ReservedProbe> {
    try {
      const probe = new ReservedProbe(await realpath(root), path);
      await verifyDirectories(probe.root, true);
      const handle = await open(join(probe.root, path), 'wx', 0o600);
      try {
        probe.identity = fileIdentity(await handle.stat({ bigint: true }));
        probe.digest = sha256(code);
        await probe.verifyEntry();
        await record?.(probe.identity, probe.digest);
        await probe.verifyEntry();
        await handle.writeFile(code, 'utf8');
        if (record) await handle.sync();
      } finally { await handle.close(); }
      return probe;
    } catch (error) { throw error instanceof MigrationAnalystError ? error : new MigrationAnalystError('PROBE_PATH'); }
  }

  static async resume(root: string, path: string, identity: string, digest: string): Promise<ReservedProbe> {
    const probe = new ReservedProbe(await realpath(root), path);
    probe.identity = identity;
    probe.digest = digest;
    await probe.verify();
    return probe;
  }

  private async verifyEntry(): Promise<string> {
    await verifyDirectories(this.root, false);
    const expected = join(this.root, this.path);
    const actual = resolveSafeProbePath(this.root, this.path);
    const entry = await lstat(expected, { bigint: true });
    if (relative(expected, actual) || !entry.isFile() || entry.nlink !== 1n || this.identity !== fileIdentity(entry)) throw new Error();
    return actual;
  }

  async readCode(): Promise<string> {
    try {
      const handle = await open(await this.verifyEntry(), 'r');
      try {
        const stat = await handle.stat({ bigint: true });
        if (this.identity !== fileIdentity(stat) || stat.size > 64_000n) throw new Error();
        const bytes = await handle.readFile();
        if (sha256(bytes) !== this.digest) throw new Error();
        return bytes.toString('utf8');
      } finally { await handle.close(); }
    } catch { throw new MigrationAnalystError('PROBE_CHANGED'); }
  }

  async verify(): Promise<string> { return sha256(await this.readCode()); }

  async repair(code: string, record?: RecordReservation): Promise<void> {
    await this.verify();
    try {
      const handle = await open(await this.verifyEntry(), 'r+');
      try {
        const identity = fileIdentity(await handle.stat({ bigint: true }));
        if (this.identity !== identity) throw new Error();
        const digest = sha256(code);
        await record?.(identity, digest);
        await this.verifyEntry();
        await handle.truncate(0);
        await handle.writeFile(code, 'utf8');
        if (record) await handle.sync();
        this.digest = digest;
      } finally { await handle.close(); }
    } catch (error) { throw error instanceof MigrationAnalystError ? error : new MigrationAnalystError('PROBE_CHANGED'); }
  }
}

export async function probeSlotIsVacant(root: string, name: string): Promise<boolean> {
  try {
    for (const part of ['.nightshift', probeDirectory]) {
      const entry = await lstat(join(root, part));
      if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
    }
    const entries = await readdir(join(root, probeDirectory));
    return !entries.some((entry) => entry.toLowerCase().startsWith(`${name.toLowerCase()}.probe.`));
  } catch (error) { return isMissing(error); }
}

/** Remove only this candidate's temporary probe file after a verified baseline failure. */
export async function cleanupFailedProbeFiles(root: string, stem: string, extensions: readonly string[]): Promise<void> {
  const realRoot = await realpath(root);
  try { await verifyDirectories(realRoot, false); }
  catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  const directory = join(realRoot, probeDirectory);
  for (const extension of extensions) {
    const target = join(directory, `${stem}.probe${extension}`);
    const entry = await lstat(target).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (!entry) continue;
    if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || relative(target, await realpath(target))) {
      throw new MigrationAnalystError('PROBE_PATH');
    }
    await unlink(target);
  }
  for (const part of [probeDirectory, '.nightshift']) {
    await rmdir(join(realRoot, part)).catch(() => undefined);
  }
}
