import { lstat, readFile, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { ProbeManifest, TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { runAntiCheatGate } from '../engine/anti-cheat.js';
import type { AntiCheatReport, AntiCheatViolationCode } from '../engine/anti-cheat.js';
import { verifyProbeLock } from '../engine/probe-lock.js';
import { runCommand } from '../engine/process-runner.js';
import { assertPinnedBaseline } from './probe-worktree.js';
import { inside, isCommit, isMissing, object, sha256 } from './analyst-safety.js';
import { assertSafeGeneratedOutput, generatedOutputPathspecs, isGeneratedOutput, UnsafeGeneratedOutputError } from './generated-output.js';

export async function engineerGit(cwd: string, ...args: string[]): Promise<string> {
  return inspectGit(cwd, args);
}

export async function inspectGit(cwd: string, args: string[], maxOutputBytes?: number, indexFile?: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  const result = await runCommand('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], { cwd, env, ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) });
  if (result.exitCode !== 0 || result.timedOut) throw new Error('Git inspection failed');
  return result.stdout;
}

async function gitPath(cwd: string, flag: string): Promise<string> {
  return realpath((await engineerGit(cwd, 'rev-parse', '--path-format=absolute', flag)).trimEnd());
}

export async function authorizeWorktree(worktreePath: string, repo: TargetRepoConfig, baseRef: string, draftHead?: string) {
  const cwd = await realpath(worktreePath);
  const source = await realpath(repo.localPath);
  if (!relative(cwd, source) || inside(cwd, source) || relative(cwd, await gitPath(cwd, '--show-toplevel'))
    || relative(source, await gitPath(source, '--show-toplevel')) || !(await lstat(join(cwd, '.git'))).isFile()
    || relative(await gitPath(cwd, '--git-common-dir'), await gitPath(source, '--git-common-dir'))) throw new Error();
  if (!isCommit(baseRef) || (draftHead !== undefined && !isCommit(draftHead))) throw new Error();
  const pinned = (await engineerGit(cwd, 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`)).trim();
  if (pinned !== baseRef) throw new Error();
  if (draftHead) await engineerGit(cwd, 'merge-base', '--is-ancestor', pinned, draftHead);
  return { cwd, source, pinned, head: draftHead ?? pinned };
}

export async function untrackedFiles(cwd: string, probe?: ProbeManifest): Promise<string[]> {
  // Reject redirects before Git can traverse them. Only Git-ignored paths in known directories are omitted.
  await assertSafeGeneratedOutput(cwd);
  const [paths, generated] = await Promise.all([
    engineerGit(cwd, 'ls-files', '--others', '-z', '--', '.', ':(exclude,glob)**/node_modules/**'),
    engineerGit(cwd, 'ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', ...generatedOutputPathspecs),
  ]);
  const ignored = new Set(generated.split('\0').filter(isGeneratedOutput));
  return paths.split('\0').filter((path) => path && path !== probe?.probeFilePath && !ignored.has(path));
}

export async function checkoutFingerprint(cwd: string, probe?: ProbeManifest, bindProbe = true): Promise<string> {
  const [head, flags, index, diff, paths] = await Promise.all([
    engineerGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}'), engineerGit(cwd, 'ls-files', '-v', '-z'),
    engineerGit(cwd, 'diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short', 'HEAD', '--'),
    engineerGit(cwd, 'diff', '--binary', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short', 'HEAD', '--'),
    untrackedFiles(cwd, probe),
  ]);
  if (paths.length > 500 || !await probeIntact(cwd, probe)) throw new Error('Checkout identity cannot be verified');
  const additions = [];
  for (const file of paths) {
    const path = join(cwd, file);
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 2_000_000) throw new Error('Checkout identity cannot be verified');
    additions.push([file, entry.mode, sha256(await readFile(path))]);
  }
  return sha256(JSON.stringify([head, flags, index, diff, additions, bindProbe ? probe?.probeSha256 : undefined]));
}

export async function assertInitialCheckout(cwd: string, head: string, probe?: ProbeManifest): Promise<void> {
  await assertPinnedBaseline(cwd, head);
  if ((await untrackedFiles(cwd, probe)).length) throw new Error();
}

const controls = ['.github/', '.env', '.gitignore', '.gitattributes', '.npmrc', '.nightshift/', '.tirion/', '.agents/',
  'sonar-project.properties', 'tsconfig', 'vitest.config', 'vite.config', 'jest.config', 'eslint.config', '.eslintrc',
  '.mocharc', '.nycrc', 'biome.json', 'babel.config', 'c8.config', '.babelrc', '.taprc', '.nyc/', '.npmignore'];
const dependencyFiles = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json']);
const fatalCodes = new Set<AntiCheatViolationCode>(['PROBE_HASH_MISMATCH', 'PROBE_PATH_MODIFIED', 'FORBIDDEN_PATH_MODIFIED']);

export function fatalReport(report: AntiCheatReport): boolean {
  return report.violations.some(({ code }) => fatalCodes.has(code));
}

export function reject(report: AntiCheatReport, code: AntiCheatViolationCode, message: string): void {
  report.passed = false;
  report.violations.push({ code, filePath: '', message, snippet: '' });
}

function withoutTarget(value: unknown, name: string) {
  const manifest = object(value);
  if (!manifest) return undefined;
  for (const section of ['dependencies', 'devDependencies']) {
    const entries = object(manifest[section]);
    if (entries) delete entries[name];
  }
  return manifest;
}

async function manifestControlsUnchanged(cwd: string, pinned: string, name: string): Promise<boolean> {
  try {
    const original: unknown = JSON.parse(await engineerGit(cwd, 'show', `${pinned}:package.json`));
    const current: unknown = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8'));
    return isDeepStrictEqual(withoutTarget(original, name), withoutTarget(current, name));
  } catch { return false; }
}

async function assertStableGit(cwd: string, head: string): Promise<boolean> {
  const [current, flags, staged] = await Promise.all([
    engineerGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}'), engineerGit(cwd, 'ls-files', '-v', '-z'),
    engineerGit(cwd, 'diff', '--cached', '--name-only', '--ignore-submodules=none', '-z', 'HEAD', '--'),
  ]);
  return current.trim() === head && !staged && !flags.split('\0').some((entry) => /^[a-zS] /.test(entry));
}

async function hasUnsafeEntry(cwd: string, files: string[]): Promise<boolean> {
  for (const file of files) {
    const path = join(cwd, file);
    try {
      const entry = await lstat(path);
      if (!entry.isFile() || entry.nlink !== 1 || relative(path, await realpath(path))) return true;
    } catch (error) { if (!isMissing(error)) throw error; }
  }
  return false;
}

const lockfiles = ['npm-shrinkwrap.json', 'package-lock.json'] as const;
export type NpmLockfile = (typeof lockfiles)[number];

export async function effectiveLockfile(cwd: string): Promise<NpmLockfile | undefined> {
  for (const file of lockfiles) {
    try { await lstat(join(cwd, file)); return file; }
    catch (error) { if (!isMissing(error)) throw error; }
  }
  return undefined;
}

async function lockfilePinsTarget(context: AuditContext): Promise<boolean> {
  const { cwd, head, candidate, requiredLockfile } = context;
  const { packageName: name, targetVersion: version } = candidate;
  const file = await effectiveLockfile(cwd);
  if (requiredLockfile && file !== requiredLockfile) return false;
  if (file) {
    try {
      const path = join(cwd, file);
      const entry = await lstat(path);
      if (!entry.isFile() || entry.nlink !== 1 || entry.size > 20_000_000) return false;
      const lock = object(JSON.parse(await readFile(path, 'utf8')));
      if (!lock) return false;
      const packages = object(lock.packages);
      if (!packages) return object(object(lock.dependencies)?.[name])?.version === version;
      const root = object(packages['']);
      const declared = [object(root?.dependencies)?.[name], object(root?.devDependencies)?.[name]].filter((value) => value !== undefined);
      return declared.length === 1 && declared[0] === version && object(packages[`node_modules/${name}`])?.version === version;
    } catch { return false; }
  }
  const tracked = await engineerGit(cwd, 'ls-tree', '--name-only', head, '--', ...lockfiles);
  return !tracked;
}

export function isVerificationPath(path: string): boolean {
  const lower = path.toLowerCase();
  const parts = lower.split('/');
  const name = parts.at(-1) ?? '';
  return parts.some(part => /^(?:__tests__|__mocks__|__fixtures__|__snapshots__|tests?|specs?|fixtures?|assertions?|test[-_]helpers)$/.test(part))
    || /(?:^|[._-])(?:test|spec|assert|assertions?|fixture|snapshot)(?:[._-]|$)/.test(name)
    || /^(?:\.mocha|\.nyc|\.tap|(?:karma|ava|playwright|cypress|babel|webpack|rollup)\.config)/.test(name)
    || controls.some(control => lower.startsWith(control));
}

export interface AuditContext {
  allowedRepairFiles?: ReadonlySet<string>;
  configuredVerificationFiles?: ReadonlySet<string>;
  cwd: string;
  pinned: string;
  head: string;
  candidate: UpgradeCandidate;
  probe?: ProbeManifest | undefined;
  baselineCount: number | null;
  requiredLockfile?: NpmLockfile | undefined;
}

export async function hasRepairChanges(context: AuditContext): Promise<boolean> {
  const tracked = await engineerGit(context.cwd, 'diff', '--name-only', '--ignore-submodules=none', context.head, '--');
  return Boolean(tracked) || (await untrackedFiles(context.cwd, context.probe)).length > 0;
}

export async function probeIntact(cwd: string, probe?: ProbeManifest): Promise<boolean> {
  if (!probe) return true;
  try {
    const path = join(cwd, probe.probeFilePath);
    const entry = await lstat(path);
    return entry.isFile() && entry.nlink === 1 && !relative(path, await realpath(path)) && (await verifyProbeLock(cwd, probe)).valid;
  } catch { return false; }
}

export async function auditUpgrade(context: AuditContext, raw = false, count?: number | null): Promise<AntiCheatReport> {
  const { cwd, pinned, head, candidate, probe, baselineCount } = context;
  let untracked: string[];
  try { untracked = await untrackedFiles(cwd, probe); }
  catch (error) {
    if (!(error instanceof UnsafeGeneratedOutputError)) throw error;
    const report: AntiCheatReport = { passed: false, violations: [], checkedFiles: [] };
    reject(report, 'FORBIDDEN_PATH_MODIFIED', error.message);
    return report;
  }
  if (untracked.length > 500) throw new Error('Too many additions to audit');
  const report = await runAntiCheatGate(cwd, {
    baseRef: pinned, packageName: candidate.packageName, expectedVersion: candidate.targetVersion,
    ...(probe ? { probeManifest: probe } : {}), untrackedFiles: untracked,
    forbiddenPathPrefixes: controls.filter((path) => path !== '.nightshift/'), baselineTestCount: baselineCount,
    ...(count === undefined ? {} : { candidateTestCount: count }),
  });
  if (!await probeIntact(cwd, probe) && !report.violations.some(({ code }) => code === 'PROBE_HASH_MISMATCH')) {
    reject(report, 'PROBE_PATH_MODIFIED', 'Locked probe path is no longer a regular entry');
  }
  if (!await lockfilePinsTarget(context)
    && !report.violations.some(({ code }) => code === 'TARGET_DEPENDENCY_REVERTED')) {
    reject(report, 'TARGET_DEPENDENCY_REVERTED', 'The dependency lockfile does not pin the target version');
  }
  if (count === null && baselineCount !== null) reject(report, 'TEST_COUNT_REDUCED', 'Candidate test count could not be verified');
  // Compare to the pinned original Git objects, including deletions and both sides of renames.
  const trackedChanges = (await engineerGit(cwd, 'diff', '--name-only', '-z', '--no-renames',
    '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', pinned, '--')).split('\0').filter(Boolean);
  const unauthorized = [...new Set([...trackedChanges, ...untracked])].filter(path =>
    isVerificationPath(path) || context.configuredVerificationFiles?.has(path) || (!raw && context.allowedRepairFiles !== undefined &&
      !dependencyFiles.has(path) && (untracked.includes(path) || !context.allowedRepairFiles.has(path))));
  if (unauthorized.length) reject(report, 'FORBIDDEN_PATH_MODIFIED',
    'Protected verification files or files outside the repair plan changed; human review is required');
  const changed = report.checkedFiles.map((path) => path.toLowerCase());
  if ((raw && changed.some((path) => !dependencyFiles.has(path))) || changed.some((path) => path.startsWith('.nightshift/'))
    || !await assertStableGit(cwd, head) || await hasUnsafeEntry(cwd, report.checkedFiles)
    || !await manifestControlsUnchanged(cwd, pinned, candidate.packageName)) {
    reject(report, 'FORBIDDEN_PATH_MODIFIED', 'The Git checkout or a protected migration control changed');
  }
  // The shared diff scanner clips snippets at source, so redaction cannot safely recover a partial credential.
  return { ...report, checkedFiles: [], violations: report.violations.map(({ code, message }) => ({ code, message, snippet: '', filePath: '' })) };
}
