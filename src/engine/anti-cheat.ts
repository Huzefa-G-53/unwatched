import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ProbeManifest } from '../contracts/schemas.js';
import { verifyProbeLock } from './probe-lock.js';
import { runCommand } from './process-runner.js';
import { readUnifiedDiff } from './unified-diff.js';

export { extractExecutedTestCount } from './test-count.js';

export const antiCheatViolationCodes = ['PROBE_HASH_MISMATCH', 'PROBE_PATH_MODIFIED', 'TEST_SUPPRESSION_ADDED',
  'LINT_OR_TYPE_SUPPRESSION_ADDED', 'SONAR_SUPPRESSION_ADDED', 'TEST_COUNT_REDUCED',
  'TARGET_DEPENDENCY_REVERTED', 'FORBIDDEN_PATH_MODIFIED'] as const;
export type AntiCheatViolationCode = typeof antiCheatViolationCodes[number];

export interface AntiCheatViolation {
  code: AntiCheatViolationCode;
  filePath: string;
  lineNumber?: number;
  snippet: string;
  message: string;
}

export interface AntiCheatReport {
  passed: boolean;
  violations: AntiCheatViolation[];
  checkedFiles: string[];
}

interface DiffOptions {
  lockedProbePath?: string;
  forbiddenPathPrefixes?: string[];
}

interface GateParams {
  baseRef: string;
  packageName: string;
  expectedVersion: string;
  probeManifest?: ProbeManifest;
  baselineTestCount?: number | null;
  candidateTestCount?: number | null;
  untrackedFiles?: readonly string[];
  forbiddenPathPrefixes?: string[];
}

const tests = /(?:^|\/)(?:test|tests|__tests__)\/|\.(?:test|spec)\./i;
const code = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|jsonc?|css|scss|less|html)$/i;
const testModifier = /(?<![\w$.])(?:test|it|describe|suite|specify|context|t)(?:\.(?:concurrent|sequential))?\.(?:skip|only|skipIf|runIf)(?:\.each)?\s*\(/;
const testAlias = /(?<![\w$.])(?:xit|xtest|xdescribe|(?:test|it)\.todo)\s*\(/;
const optionDeclaration = /(?<![\w$.])(?:test|it|describe|suite)\s*\(\s*(?:'[^'\\]*'|"[^"\\]*")\s*,\s*\{/;
const skipOption = /[,{]\s*(?:skip|only)\s*:\s*true\b/;

function addsTestSuppression(text: string): boolean {
  if (testModifier.test(text) || testAlias.test(text)) return true;
  const declaration = optionDeclaration.exec(text);
  if (!declaration) return false;
  const start = declaration.index + declaration[0].length - 1;
  const end = text.indexOf('}', start);
  return skipOption.test(text.slice(start, end === -1 ? undefined : end));
}
const lintOrType = /(?:@ts-(?:ignore|expect-error|nocheck)|\b(?:eslint-disable|biome-ignore))\b/;

function normalizedPath(file: string): string {
  return file.replaceAll('\\', '/').replace(/^\.\//, '').toLowerCase();
}

function pathViolations(filePath: string, lockedPath: string | undefined, forbidden: string[]): AntiCheatViolation[] {
  const violations: AntiCheatViolation[] = [];
  const path = normalizedPath(filePath);
  if (path.startsWith('.nightshift/probes/') || path === '.nightshift/probes' || path === lockedPath) {
    violations.push({ code: 'PROBE_PATH_MODIFIED', filePath, snippet: filePath, message: 'A protected probe path was changed' });
  }
  if (forbidden.some((prefix) => path.startsWith(prefix) || `${path}/` === prefix)) {
    violations.push({ code: 'FORBIDDEN_PATH_MODIFIED', filePath, snippet: filePath, message: 'A forbidden path was changed' });
  }
  return violations;
}

function addedViolations(filePath: string, lineNumber: number, text: string): AntiCheatViolation[] {
  const violations: AntiCheatViolation[] = [];
  const evidence = { filePath, lineNumber, snippet: text.trim().slice(0, 250) };
  if (tests.test(filePath) && addsTestSuppression(text)) {
    violations.push({ ...evidence, code: 'TEST_SUPPRESSION_ADDED', message: 'A test skip, focus, or todo was added' });
  }
  if (!code.test(filePath)) return violations;
  if (lintOrType.test(text)) {
    violations.push({ ...evidence, code: 'LINT_OR_TYPE_SUPPRESSION_ADDED', message: 'A lint or type suppression was added' });
  }
  if (/\bNOSONAR\b/.test(text)) {
    violations.push({ ...evidence, code: 'SONAR_SUPPRESSION_ADDED', message: 'A Sonar suppression was added' });
  }
  return violations;
}

export function inspectDiffForCheats(unifiedDiff: string, options: DiffOptions): AntiCheatReport {
  const violations: AntiCheatViolation[] = [];
  const checkedFiles = new Set<string>();
  const locked = options.lockedProbePath === undefined ? undefined : normalizedPath(options.lockedProbePath);
  const forbidden = (options.forbiddenPathPrefixes ?? ['.github/workflows/', '.env']).map(normalizedPath);
  for (const { paths, destination, added } of readUnifiedDiff(unifiedDiff)) {
    for (const path of paths) {
      checkedFiles.add(path);
      for (const violation of pathViolations(path, locked, forbidden)) violations.push(violation);
    }
    if (!destination) continue;
    for (const { lineNumber, text } of added) {
      for (const violation of addedViolations(destination, lineNumber, text)) violations.push(violation);
    }
  }
  return { passed: violations.length === 0, violations, checkedFiles: [...checkedFiles] };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export async function verifyTargetDependencyInstalled(
  worktreePath: string, packageName: string, expectedVersion: string,
): Promise<AntiCheatViolation | null> {
  const filePath = 'package.json';
  const manifestPath = join(worktreePath, filePath);
  const evidence = { code: 'TARGET_DEPENDENCY_REVERTED', filePath, snippet: `${packageName}: ${expectedVersion}` } as const;
  try {
    if (!(await lstat(manifestPath)).isFile()) throw new Error('Not a regular file');
    const parsed: unknown = JSON.parse(await readFile(manifestPath, 'utf8'));
    const manifest = record(parsed);
    const declarations = ['dependencies', 'devDependencies', 'optionalDependencies']
      .map((section) => record(manifest[section]))
      .filter((section) => Object.hasOwn(section, packageName));
    if (declarations.length && declarations.every((section) => section[packageName] === expectedVersion)) return null;
  } catch {
    return { ...evidence, message: 'Could not read the target dependency declaration' };
  }
  return { ...evidence, message: 'The target dependency is not declared at the exact requested version' };
}

async function checkoutDiff(cwd: string, baseRef: string): Promise<string> {
  // Inherited Git overrides must not redirect the repository or index being inspected.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  const gitOptions = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', cwd];
  const base = await runCommand('git', [...gitOptions, 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`], { cwd, env });
  const sha = base.stdout.trim();
  if (base.exitCode !== 0 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error('Could not resolve the anti-cheat baseline commit');
  const result = await runCommand('git', [
    ...gitOptions, 'diff', '--no-ext-diff', '--no-textconv', '--text', '--no-color', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/',
    '--ignore-submodules=none', '--submodule=short', '--find-renames', '-U0', sha, '--',
  ], { cwd, env });
  if (result.exitCode !== 0) throw new Error('Could not inspect the anti-cheat Git diff');
  return result.stdout;
}

function compareCounts(baseline: number | null | undefined, candidate: number | null | undefined): AntiCheatViolation | null {
  if (baseline == null || candidate == null || candidate >= baseline) return null;
  return { code: 'TEST_COUNT_REDUCED', filePath: '', snippet: `${baseline} -> ${candidate}`, message: 'Fewer tests executed than at baseline' };
}

async function inspectUntracked(cwd: string, files: readonly string[], options: DiffOptions): Promise<AntiCheatViolation[]> {
  const violations: AntiCheatViolation[] = [];
  const forbidden = (options.forbiddenPathPrefixes ?? ['.github/workflows/', '.env']).map(normalizedPath);
  for (const file of files) {
    const path = resolve(cwd, file);
    const suffix = relative(cwd, path);
    if (!suffix || suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) throw new Error('Invalid untracked path');
    const protectedPath = pathViolations(file, options.lockedProbePath && normalizedPath(options.lockedProbePath), forbidden);
    violations.push(...protectedPath);
    if (protectedPath.length) continue;
    const entry = await lstat(path);
    if (!entry.isFile() || entry.nlink !== 1 || entry.size > 2_000_000) {
      violations.push({ code: 'FORBIDDEN_PATH_MODIFIED', filePath: file, snippet: '', message: 'Untracked file could not be audited' });
      continue;
    }
    (await readFile(path, 'utf8')).split('\n').forEach((line, index) => {
      for (const violation of addedViolations(file, index + 1, line)) violations.push(violation);
    });
  }
  return violations;
}

// Compare a stable checkout against the review baseline, including any locked probe.
export async function runAntiCheatGate(worktreePath: string, params: GateParams): Promise<AntiCheatReport> {
  const cwd = resolve(worktreePath);
  const options: DiffOptions = {};
  if (params.forbiddenPathPrefixes) options.forbiddenPathPrefixes = params.forbiddenPathPrefixes;
  const violations: AntiCheatViolation[] = [];
  if (params.probeManifest) {
    const path = params.probeManifest.probeFilePath;
    options.lockedProbePath = isAbsolute(path) ? relative(cwd, path).split(sep).join('/') : path;
    const lock = await verifyProbeLock(cwd, params.probeManifest);
    if (!lock.valid) {
      violations.push({ code: 'PROBE_HASH_MISMATCH', filePath: options.lockedProbePath, snippet: lock.actualSha256 ?? '', message: lock.reason ?? 'Probe lock verification failed' });
    }
  }
  const dependency = await verifyTargetDependencyInstalled(cwd, params.packageName, params.expectedVersion);
  if (dependency) violations.push(dependency);
  const diff = inspectDiffForCheats(await checkoutDiff(cwd, params.baseRef), options);
  for (const violation of diff.violations) violations.push(violation);
  const count = compareCounts(params.baselineTestCount, params.candidateTestCount);
  if (count) violations.push(count);
  const untracked = params.untrackedFiles ?? [];
  for (const violation of await inspectUntracked(cwd, untracked, options)) violations.push(violation);
  return { passed: violations.length === 0, violations, checkedFiles: [...new Set([...diff.checkedFiles, ...untracked])] };
}
