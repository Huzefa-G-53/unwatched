import { constants } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { effectiveLockfile } from '../agents/engineer-audit.js';
import { assertSafeGeneratedOutput, GeneratedOutputBudgetExceededError, isGeneratedOutput, UnsafeGeneratedOutputError } from '../agents/generated-output.js';
import { detectTestRunner } from '../agents/analyst-context.js';
import { isCommit, isMissing, object } from '../agents/analyst-safety.js';
import { probeCommand } from '../agents/probe-worktree.js';
import type { AppConfig } from '../config/loader.js';
import { npmDisablesWorkspaces, npmScriptName, parseTestCommand, unsupportedNpmContext } from '../engine/stage-command.js';
import { npmRootContext, npmStrictSsl } from '../engine/npm-config.js';
import type { CommandRunner } from '../engine/process-runner.js';
import { assertPublishingOrigin } from '../workflows/pr-lifecycle-git.js';
import { upgradePublishingTarget } from '../workflows/upgrade-pipeline.js';

export interface Check {
  check: string;
  status: 'pass' | 'warn' | 'fail' | 'unverified';
  detail: string;
}

export function checkRow(check: string, status: Check['status'], detail: string): Check {
  return { check, status, detail };
}

export function npmTlsCheck(label: string, status: Awaited<ReturnType<typeof npmStrictSsl>>, live: boolean): Check {
  if (status === 'secure') return checkRow(label, 'pass', 'npm strict-ssl is enabled');
  if (status === 'unsafe') return checkRow(label, live ? 'fail' : 'warn', 'npm strict-ssl is disabled; remove the override or set strict-ssl=true in the affected scope');
  return checkRow(label, 'unverified', 'Could not verify effective npm strict-ssl without network access');
}

export function boundedCommand(run: CommandRunner, env: NodeJS.ProcessEnv) {
  return async (cwd: string, file: string, args: string[], maxOutputBytes = 4096, stdin?: string) => {
    try {
      const result = await run(file, args, { cwd, env, timeoutMs: 10_000, maxOutputBytes, ...(stdin === undefined ? {} : { stdin }) });
      if (!result.timedOut && !result.signal && Buffer.byteLength(result.stdout) <= maxOutputBytes) return result;
    } catch { /* Never surface a process error or its output. */ }
  };
}

type Inspect = ReturnType<typeof boundedCommand>;
const gitFlags = ['--no-optional-locks', '--no-lazy-fetch', '-c', 'core.fsmonitor=false'];
const maxGitBytes = 1_048_576;
const maxManifestBytes = 262_144;
const maxLockfileBytes = 8_388_608;
const maxGeneratedEntries = 4096;

async function gitText(inspect: Inspect, cwd: string, args: string[], maxOutputBytes?: number, stdin?: string) {
  const result = await inspect(cwd, 'git', [...gitFlags, ...args], maxOutputBytes, stdin);
  if (result?.exitCode === 0) return result.stdout;
}

async function pathKind(path: string, followLink = false): Promise<'directory' | 'absent' | 'other'> {
  try { return (await (followLink ? stat : lstat)(path)).isDirectory() ? 'directory' : 'other'; }
  catch (error) { return isMissing(error) ? 'absent' : 'other'; }
}

async function readJson(path: string, maxBytes: number): Promise<Record<string, unknown>> {
  const initial = await lstat(path);
  if (!initial.isFile() || initial.size > maxBytes) throw new Error();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const entry = await file.stat();
    if (!entry.isFile() || entry.dev !== initial.dev || entry.ino !== initial.ino || entry.size > maxBytes) throw new Error();
    const bytes = Buffer.allocUnsafe(entry.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== entry.size) throw new Error();
    const result = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))));
    if (!result) throw new Error();
    return result;
  } finally { await file.close(); }
}

const dependencies = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'] as const;

function validManifest(manifest: Record<string, unknown>): boolean {
  return [...dependencies, 'scripts'].every((key) => {
    const value = manifest[key];
    const map = object(value);
    return value === undefined || (map !== undefined && Object.values(map).every((part) => typeof part === 'string'));
  });
}

async function manifestChecks(cwd: string, name: string) {
  const label = `${name} manifest`;
  try {
    const manifest = await readJson(join(cwd, 'package.json'), maxManifestBytes);
    if (!validManifest(manifest)) throw new Error();
    return { manifest, check: checkRow(label, 'pass', 'package.json is a readable npm manifest') };
  } catch {
    return { check: checkRow(label, 'fail', 'package.json is missing, invalid, or exceeds the inspection limit') };
  }
}

async function checkLockfile(cwd: string, name: string): Promise<Check> {
  const label = `${name} lockfile`;
  try {
    const file = await effectiveLockfile(cwd);
    if (!file) return checkRow(label, 'fail', 'No npm-shrinkwrap.json or package-lock.json');
    const lockfile = await readJson(join(cwd, file), maxLockfileBytes);
    if (lockfile.lockfileVersion !== 1 && lockfile.lockfileVersion !== 2 && lockfile.lockfileVersion !== 3) throw new Error();
    return checkRow(label, 'pass', `${file} is readable and declares a supported lockfile version`);
  } catch {
    return checkRow(label, 'fail', 'The effective npm lockfile is unreadable, invalid, or exceeds the inspection limit');
  }
}

async function checkTestCommand(configured: string, manifest: Record<string, unknown> | undefined, name: string,
  verifyNpmRoot: (file: string, disableWorkspaces: boolean) => Promise<boolean>,
) {
  const label = `${name} test command`;
  try {
    const argv = parseTestCommand(configured);
    const script = npmScriptName(argv);
    if (script === null || (script && !await verifyNpmRoot(argv[0], npmDisablesWorkspaces(argv)))) {
      return checkRow(label, 'unverified', unsupportedNpmContext);
    }
    if (script === '') return checkRow(label, 'fail', 'The npm test command does not name a script');
    if (script && !manifest) return checkRow(label, 'unverified', 'The npm script could not be checked without a valid manifest');
    if (script) {
      const scripts = object(manifest?.scripts) ?? {};
      const body = scripts[script];
      if (!Object.hasOwn(scripts, script) || typeof body !== 'string' || !body.trim()) {
        return checkRow(label, 'fail', 'The selected npm script is missing or empty');
      }
    }
    return checkRow(label, 'pass', 'Command syntax is valid; no tests ran');
  } catch {
    return checkRow(label, 'fail', 'The configured test command cannot be parsed without a shell');
  }
}

async function checkBaseline(cwd: string, baseBranch: string, name: string, inspect: Inspect): Promise<Check> {
  const label = `${name} base branch`;
  const ref = `refs/heads/${baseBranch}`;
  const [head, base, branch] = await Promise.all([
    gitText(inspect, cwd, ['rev-parse', '--verify', 'HEAD^{commit}']),
    gitText(inspect, cwd, ['show-ref', '--verify', '--hash', '--', ref]),
    inspect(cwd, 'git', [...gitFlags, 'symbolic-ref', '--quiet', 'HEAD']),
  ]);
  if (!isCommit(head?.trim()) || head?.trim() !== base?.trim()) {
    return checkRow(label, 'fail', 'HEAD could not be verified against the configured local base branch');
  }
  if (branch?.exitCode === 1) return checkRow(label, 'pass', 'Detached HEAD matches the configured local base commit');
  const active = branch?.exitCode === 0 ? branch.stdout.trim() : undefined;
  if (active === ref) return checkRow(label, 'pass', 'The configured base branch is checked out at its local commit');
  if (active?.startsWith('refs/heads/')) return checkRow(label, 'pass', 'A different checked-out branch shares the configured local base commit');
  return checkRow(label, 'unverified', 'The local base commit matches HEAD, but the checked-out branch could not be identified');
}

function nulRecords(stdout: string | undefined): string[] | undefined {
  return stdout?.endsWith('\0') ? stdout.slice(0, -1).split('\0') : undefined;
}

async function hasNoFilters(cwd: string, paths: string[], inspect: Inspect): Promise<boolean> {
  // Status may run a clean or process filter. Check the selected attributes without invoking any filter.
  const attributes = nulRecords(await gitText(inspect, cwd, ['check-attr', '-z', '--stdin', 'filter'], maxGitBytes, `${paths.join('\0')}\0`));
  const builtin = attributes?.length === paths.length * 3 && paths.every((path, index) => {
    const [actual, name, value] = attributes.slice(index * 3, index * 3 + 3);
    return actual === path && name === 'filter' && (value === 'unspecified' || value === 'unset' || value === 'set');
  });
  if (!builtin) return false;
  // These labels are also legal driver names, so rule out their executable overrides.
  const filters = await inspect(cwd, 'git', [...gitFlags, 'config', '--name-only', '--get-regexp',
    '^filter\\.(set|unset|unspecified)\\.(clean|process)$']);
  return filters?.exitCode === 1;
}

function allowedOutput(record: string): boolean {
  if (!(record.startsWith('!! ') || record.startsWith('?? '))) return false;
  const path = record.slice(3);
  return /(?:^|\/)node_modules\//.test(path) || (record.startsWith('!! ') && isGeneratedOutput(path));
}

async function checkCleanliness(cwd: string, name: string, inspect: Inspect): Promise<Check> {
  const label = `${name} cleanliness`;
  const entries = nulRecords(await gitText(inspect, cwd, ['ls-files', '-v', '--stage', '-z'], maxGitBytes));
  if (!entries?.length || entries.some((entry) => entry.includes('\uFFFD') || !/^[A-Za-z] [0-7]{6} (?:[a-f0-9]{40}|[a-f0-9]{64}) [0-3]\t/.test(entry))) {
    return checkRow(label, 'unverified', 'Could not inspect the index within the output limit');
  }
  if (entries.some((entry) => /^[a-zS] /.test(entry))) {
    return checkRow(label, 'fail', 'The Git index has skip-worktree or assume-unchanged entries');
  }
  if (entries.some((entry) => /^. 160000 /.test(entry))) {
    return checkRow(label, 'unverified', 'Submodule cleanliness was not checked');
  }
  try {
    await assertSafeGeneratedOutput(cwd, maxGeneratedEntries);
  } catch (error) {
    if (error instanceof UnsafeGeneratedOutputError) return checkRow(label, 'fail', 'Generated output contains unsafe filesystem entries');
    if (error instanceof GeneratedOutputBudgetExceededError) return checkRow(label, 'unverified', 'Generated output exceeded the inspection limit');
    return checkRow(label, 'unverified', 'Generated output could not be inspected');
  }
  const paths = entries.map((entry) => entry.slice(entry.indexOf('\t') + 1));
  if (paths.some(path => /(?:^|\/)node_modules\//.test(path))) {
    return checkRow(label, 'unverified', 'The index tracks files under node_modules, outside the bounded status check');
  }
  if (!await hasNoFilters(cwd, paths, inspect)) {
    return checkRow(label, 'unverified', 'Git filter attributes could not be ruled out without executing them');
  }
  // The branch header distinguishes a clean checkout from output omitted by the capture limit.
  const status = nulRecords(await gitText(inspect, cwd, ['status', '--porcelain=v1', '--branch', '-z', '--no-renames',
    '--untracked-files=all', '--ignored=traditional', '--ignore-submodules=all', '--', '.', ':(exclude,glob)**/node_modules/**'], maxGitBytes));
  if (!status?.[0]?.startsWith('## ')) return checkRow(label, 'unverified', 'Could not read Git status within the output limit');
  return status.slice(1).every(allowedOutput)
    ? checkRow(label, 'pass', 'No Git changes or unexpected untracked files found')
    : checkRow(label, 'fail', 'Git found changes or unexpected untracked files');
}

async function checkAuthor(cwd: string, name: string, inspect: Inspect): Promise<Check> {
  const ids = await Promise.all(['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT'].map((kind) => gitText(inspect, cwd, ['var', kind])));
  return ids.every((value) => value && /^.+ <[^<>\r\n]+> \d+ [+-]\d{4}$/.test(value.trim()))
    ? checkRow(`${name} Git identity`, 'pass', 'Git can resolve the author and committer locally')
    : checkRow(`${name} Git identity`, 'warn', 'Configure a Git author and committer before publishing');
}

async function checkOrigin(cwd: string, repo: AppConfig['repos'][number], name: string, inspect: Inspect): Promise<Check> {
  try {
    await assertPublishingOrigin(cwd, upgradePublishingTarget(repo), async (path, ...args) => {
      const value = await gitText(inspect, path, args);
      if (value === undefined) throw new Error();
      return value;
    });
    return checkRow(`${name} publish origin`, 'pass', 'Local fetch and push URLs match the configured HTTPS GitHub fork');
  } catch {
    return checkRow(`${name} publish origin`, 'warn', 'Configure a matching HTTPS GitHub fetch and push origin targeting main for publishing');
  }
}

async function checkRunner(cwd: string, name: string, testCommand: string, validTestCommand: boolean): Promise<Check[]> {
  const label = `${name} test runner`;
  const readiness = `${name} installed readiness`;
  // The command check has already verified npm's package context for this same argv.
  const runner = validTestCommand ? await detectTestRunner(cwd, { testCommand, verifyNpmRoot: async () => true }) : 'unknown';
  const checks = [runner === 'unknown' ? checkRow(label, 'unverified', 'No supported probe runner could be identified')
    : checkRow(label, 'pass', `The analyst's probe detector selected ${runner}`)];
  const modules = await pathKind(join(cwd, 'node_modules'));
  if (runner !== 'unknown' && runner !== 'node-test') {
    try {
      await probeCommand(cwd, runner, 'unused');
    } catch {
      return [...checks, checkRow(readiness, 'unverified', 'The local probe runner entry point was not found; no installation was attempted')];
    }
    checks.push(checkRow(`${name} probe runner entry`, 'pass', 'The local probe runner entry point is present'));
  }
  return [...checks, checkRow(readiness, 'unverified', modules === 'directory'
    ? 'node_modules is present; the dependency graph and test execution were not verified'
    : 'No plain node_modules directory found; dependencies were not installed or verified')];
}

export async function checkRepos(config: AppConfig, cwd: string, inspect: Inspect,
  npmEnv: NodeJS.ProcessEnv, run: CommandRunner, live: boolean,
): Promise<Check[]> {
  const checks: Check[] = [];
  for (const [index, repo] of config.repos.entries()) {
    const name = `Checkout #${index + 1}`;
    const path = resolve(cwd, repo.localPath);
    const kind = await pathKind(path, true);
    if (kind === 'absent' && config.repoSource === 'repos.example.json') {
      checks.push(checkRow(name, 'warn', 'Example checkout is not present'));
      continue;
    }
    const root = kind === 'directory' && await gitText(inspect, path, ['rev-parse', '--is-inside-work-tree', '--show-prefix']);
    if (typeof root !== 'string' || root.replaceAll('\r\n', '\n') !== 'true\n\n') {
      checks.push(checkRow(name, 'fail', 'localPath does not point to a valid Git checkout root'));
      continue;
    }
    checks.push(checkRow(name, 'pass', 'Git checkout root is valid'));
    const manifest = await manifestChecks(path, name);
    const command = await checkTestCommand(repo.testCommand, manifest.manifest, name,
      (file, disableWorkspaces) => npmRootContext(path, file, disableWorkspaces, npmEnv, run));
    checks.push(npmTlsCheck(`${name} npm TLS`, await npmStrictSsl(path, npmEnv, run), live));
    checks.push(...await Promise.all([
      checkBaseline(path, repo.baseBranch, name, inspect), checkCleanliness(path, name, inspect), checkLockfile(path, name),
    ]), manifest.check, command);
    checks.push(checkRow(`${name} clean install compatibility`, 'unverified',
      'npm ci was not run; dependency resolution and manifest-lockfile consistency were not verified'));
    checks.push(...await checkRunner(path, name, repo.testCommand, command.status === 'pass'));
    checks.push(...await Promise.all([checkAuthor(path, name, inspect), checkOrigin(path, repo, name, inspect)]));
  }
  return checks;
}
