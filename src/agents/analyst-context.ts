import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TargetRepoConfig } from '../contracts/schemas.js';
import { localTestRunners, npmDisablesWorkspaces, npmScriptName, parseTestCommand, testRunnerForCommand } from '../engine/stage-command.js';
import type { TestRunner } from '../engine/stage-command.js';
import { isPackageName } from '../engine/upgrade-identity.js';
import { npmRootContext } from '../engine/npm-config.js';
import { redactSonarQubeCredential, SonarResourceUnavailable } from '../integrations/sonarqube-client.js';
import type { createSonarQubeClient, SonarMeasure } from '../integrations/sonarqube-client.js';
import { cap, credentialRedactor, isSafeRelativePath, object } from './analyst-safety.js';
import { packageReferences } from './call-site-lexer.js';

export { fetchReleaseContext } from './release-context.js';
export type { ReleaseContext, ReleaseContextOptions } from './release-context.js';

export type { TestRunner } from '../engine/stage-command.js';
export interface CallSite { path: string; line: number; snippet: string }
export interface CallSiteEvidence {
  affectedFiles: string[];
  callSites: CallSite[];
  testFiles: string[];
  testRunner: TestRunner;
  truncated: boolean;
}
export interface ScanOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxSnippetsPerFile?: number;
  maxSnippetChars?: number;
  maxTotalChars?: number;
  redact?: (text: string) => string;
  trackedFiles?: ReadonlySet<string>;
  testCommand?: string;
}

const excluded = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.worktrees', '.nightshift', '.omega', 'runs']);
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const testFile = /(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|^(?:test|spec)\.[cm]?[jt]sx?$)/i;

async function readBounded(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size > maxBytes) return undefined;
    const file = await open(path, 'r');
    try {
      const bytes = Buffer.allocUnsafe(maxBytes + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      return bytesRead <= maxBytes ? bytes.toString('utf8', 0, bytesRead) : undefined;
    } finally { await file.close(); }
  } catch { return undefined; }
}

function scriptRunner(script: string): TestRunner {
  try { return testRunnerForCommand(parseTestCommand(script)); }
  catch { return 'unknown'; }
}

export async function detectTestRunner(root: string,
  options: Pick<ScanOptions, 'testCommand' | 'trackedFiles'> & { verifyNpmRoot?: typeof npmRootContext } = {},
): Promise<TestRunner> {
  try {
    let scriptName = 'test';
    if (options.testCommand !== undefined) {
      const argv = parseTestCommand(options.testCommand);
      const configured = testRunnerForCommand(argv);
      if (configured !== 'unknown') return configured;
      const selected = npmScriptName(argv);
      if (!selected || (options.trackedFiles && !options.trackedFiles.has('package.json')) ||
        !await (options.verifyNpmRoot ?? npmRootContext)(root, argv[0], npmDisablesWorkspaces(argv))) return 'unknown';
      scriptName = selected;
    }
    if (options.trackedFiles && !options.trackedFiles.has('package.json')) return 'unknown';
    const manifest = object(JSON.parse(await readBounded(join(root, 'package.json'), 262_144) ?? 'null'));
    const scripts = object(manifest?.scripts);
    const script = scripts && Object.hasOwn(scripts, scriptName) ? scripts[scriptName] : undefined;
    if (typeof script === 'string') {
      // Keep quoted operators inside arguments instead of treating them as another test command.
      const segments = script.match(/(?:"[^"]*"|'[^']*'|[^"';|&])+/g) ?? [];
      const detected = new Set(segments.map(scriptRunner).filter((runner) => runner !== 'unknown'));
      return detected.size === 1 ? [...detected][0] ?? 'unknown' : 'unknown';
    }
    if (scriptName !== 'test') return 'unknown';
    const dependencies = { ...object(manifest?.dependencies), ...object(manifest?.devDependencies) };
    const declared = localTestRunners.filter((name) => Object.hasOwn(dependencies, name));
    return declared.length === 1 ? declared[0] ?? 'unknown' : 'unknown';
  } catch { return 'unknown'; }
}

async function* sourcePaths(root: string, directory = ''): AsyncGenerator<string> {
  const entries = await readdir(join(root, directory), { withFileTypes: true });
  const candidates = entries.filter((entry) => !excluded.has(entry.name.toLowerCase()) && isSafeRelativePath(entry.name));
  const sortKey = (entry: (typeof candidates)[number]) => `${entry.name}${entry.isDirectory() ? '/' : ''}`;
  candidates.sort((a, b) => sortKey(a) < sortKey(b) ? -1 : Number(sortKey(a) > sortKey(b)));
  for (const entry of candidates) {
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (!isSafeRelativePath(path)) continue;
    if (entry.isDirectory()) yield* sourcePaths(root, path);
    else if (entry.isFile() && sourceFile.test(path)) yield path;
  }
}

export async function scanPackageCallSites(worktreePath: string, packageName: string, options: ScanOptions = {}): Promise<CallSiteEvidence> {
  if (!isPackageName(packageName)) throw new Error('Invalid package name for call-site scan');
  if (!await lstat(worktreePath).then((entry) => entry.isDirectory(), () => false)) throw new Error('Could not scan worktree source files');
  const maxFiles = cap(options.maxFiles, 2_000, 10_000);
  const maxFileBytes = cap(options.maxFileBytes, 262_144, 1_048_576);
  const perFile = cap(options.maxSnippetsPerFile, 6, 30);
  const snippetLimit = cap(options.maxSnippetChars, 450, 2_000);
  let remaining = cap(options.maxTotalChars, 12_000, 40_000);
  const redactEnvironment = credentialRedactor();
  const redact = (text: string) => redactEnvironment(options.redact?.(text) ?? text);
  const testRunner = await detectTestRunner(worktreePath, options);
  const result: CallSiteEvidence = { affectedFiles: [], callSites: [], testFiles: [], testRunner, truncated: false };
  let scanned = 0;
  try {
    for await (const path of sourcePaths(worktreePath)) {
      if (options.trackedFiles && !options.trackedFiles.has(path)) continue;
      if (++scanned > maxFiles) { result.truncated = true; break; }
      if (redact(path) !== path) { result.truncated = true; continue; }
      if (testFile.test(path) || path.split('/').some((part) => ['test', 'tests', '__tests__'].includes(part))) result.testFiles.push(path);
      const source = await readBounded(join(worktreePath, path), maxFileBytes);
      if (source === undefined) { result.truncated = true; continue; }
      let matches = 0;
      let safeSource: string | undefined;
      for (const match of packageReferences(source, packageName)) {
        if (++matches === 1) result.affectedFiles.push(path);
        if (matches > perFile || remaining <= path.length) { result.truncated = true; break; }
        // Slice only redacted source: a credential can cross either excerpt boundary.
        safeSource ??= redact(source);
        const start = safeSource === source ? match.start : redact(source.slice(0, match.start)).length;
        const snippet = safeSource.slice(start, start + Math.min(snippetLimit, remaining - path.length));
        remaining -= path.length + snippet.length;
        result.callSites.push({ path, line: match.line, snippet });
      }
    }
  } catch { throw new Error('Could not scan worktree source files'); }
  return result;
}

export type AnalystSonarClient = Pick<ReturnType<typeof createSonarQubeClient>, 'getProjectIssues' | 'getProjectMeasures'>;
const metrics = ['bugs', 'vulnerabilities', 'security_hotspots', 'complexity'];

function metricNotes(measures: SonarMeasure[]): string[] {
  const values = new Map<string, string>();
  for (const { metric, value } of measures) {
    if (value !== undefined && /^\d{1,16}(?:\.\d{1,8})?$/.test(value)) values.set(metric, value);
  }
  return metrics.some(metric => values.has(metric))
    ? metrics.map(metric => `SonarQube project ${metric}: ${values.get(metric) ?? 'unavailable'}.`) : [];
}

export async function collectSonarRiskNotes(repo: TargetRepoConfig, affectedFiles: string[], sonarClient?: AnalystSonarClient,
  redactInput?: (text: string) => string): Promise<string[]> {
  if (!sonarClient || !repo.sonarProjectKey?.trim()) return ['SonarQube baseline skipped: no client or project key configured.'];
  const redactEnvironment = credentialRedactor();
  const redact = (text: string) => redactEnvironment(redactSonarQubeCredential(sonarClient, redactInput?.(text) ?? text));
  const files = [...new Set(affectedFiles.filter(isSafeRelativePath))].sort((a, b) => a.localeCompare(b, 'en')).slice(0, 50);
  const notes: string[] = [];
  let hasBaseline = false;
  try {
    const measures = metricNotes(await sonarClient.getProjectMeasures(repo.sonarProjectKey, { branch: repo.baseBranch, metrics: [...metrics] }));
    hasBaseline = measures.length > 0;
    notes.push(...(hasBaseline ? measures : ['SonarQube baseline measures are unavailable.']));
  } catch (error) {
    notes.push(error instanceof SonarResourceUnavailable ? 'SonarQube baseline analysis is unavailable.' : 'SonarQube baseline measures request failed.');
  }
  if (!files.length) return notes;
  try {
    const issues = await sonarClient.getProjectIssues(repo.sonarProjectKey, { branch: repo.baseBranch, filePaths: files, maxItems: 25 });
    const paths = new Set(files.map((file) => `${repo.sonarProjectKey}:${file}`));
    const findings = issues.filter(({ component }) => paths.has(component)).map(({ component, line, rule, severity, message }) =>
      redact(`SonarQube file finding ${component.slice(repo.sonarProjectKey.length + 1)}:${line ?? '?'} ${severity ?? 'unrated'} ${rule}: ${message}`).slice(0, 450));
    notes.push(...findings.sort((a, b) => a.localeCompare(b, 'en')).slice(0, 25));
    if (!findings.length) notes.push(hasBaseline && !issues.length
      ? 'SonarQube returned no open findings for the selected files.'
      : 'No matching file findings could be verified; this does not establish zero risk.');
  } catch (error) {
    notes.push(error instanceof SonarResourceUnavailable ? 'SonarQube file analysis is unavailable.' : 'SonarQube file findings request failed.');
  }
  return notes;
}
