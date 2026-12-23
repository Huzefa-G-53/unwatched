import type { Dirent } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { TargetRepoConfig } from '../contracts/schemas.js';
import { localTestRunners, npmDisablesWorkspaces, npmScriptName, parseTestCommand, testRunnerForCommand } from '../engine/stage-command.js';
import type { TestRunner } from '../engine/stage-command.js';
import { isPackageName } from '../engine/upgrade-identity.js';
import { npmRootContext } from '../engine/npm-config.js';
import { redactSonarQubeCredential, SonarResourceUnavailable } from '../integrations/sonarqube-client.js';
import type { createSonarQubeClient, SonarMeasure } from '../integrations/sonarqube-client.js';
import { cap, credentialRedactor, inside, isSafeRelativePath, object, redactEvidenceText } from './analyst-safety.js';
import { compatibleTestImport, dependencyUsage, excerpt, parseSource, testEvidence } from './application-usage.js';
import type { EvidenceKind, EvidenceSpan } from './application-usage.js';

export { fetchReleaseContext } from './release-context.js';
export type { ReleaseContext, ReleaseContextOptions } from './release-context.js';

export type { TestRunner } from '../engine/stage-command.js';
export interface CallSite { path: string; line: number; snippet: string; kind?: EvidenceKind }
export interface CallSiteEvidence {
  affectedFiles: string[];
  callSites: CallSite[];
  testFiles: string[];
  testRunner: TestRunner;
  truncated: boolean;
  referenceCount?: number;
  usageCount?: number;
  applicationFileCount?: number;
  relevantTestFileCount?: number;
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

const excluded = new Set(['node_modules', 'dist', 'build', 'coverage', 'runs', 'out', 'generated', 'vendor', '__generated__']);
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const generatedFile = /(?:\.min\.|\.bundle\.|\.generated\.|\.d\.[cm]?ts$)/i;
const testFile = /(?:[.-](?:test|spec)\.[cm]?[jt]sx?$|^(?:test|spec)\.[cm]?[jt]sx?$)/i;

async function readBounded(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size > maxBytes) return undefined;
    const file = await open(path, 'r');
    try {
      const bytes = Buffer.allocUnsafe(maxBytes + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead > maxBytes || bytes.subarray(0, bytesRead).includes(0)) return undefined;
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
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

/** The repository's declared engines.node range, or null when absent or unusable. */
export async function readPackageNodeEngine(root: string, trackedFiles?: ReadonlySet<string>): Promise<string | null> {
  if (trackedFiles && !trackedFiles.has('package.json')) return null;
  try {
    const manifest = object(JSON.parse(await readBounded(join(root, 'package.json'), 262_144) ?? 'null'));
    const range = object(manifest?.engines)?.node;
    return typeof range === 'string' && /^[\w\s.^~<>=|*x-]{1,120}$/i.test(range) ? range.trim() : null;
  } catch { return null; }
}

const compare = (a: string, b: string) => a < b ? -1 : Number(a > b);
const isTest = (path: string) => testFile.test(path) || path.split('/').some(part => ['test', 'tests', '__tests__'].includes(part));
const excludedPart = (part: string) => part.startsWith('.') || excluded.has(part.toLowerCase());

function toolingConfig(path: string, name: string): boolean {
  const file = path.split('/').at(-1)?.toLowerCase();
  return Boolean(file && (file === `${name}.config` || file.startsWith(`${name}.config.`) || file === `.${name}rc` || file.startsWith(`.${name}rc.`)) &&
    /(?:rc$|config$|\.(?:[cm]?[jt]s|json|ya?ml)$)/.test(file));
}

async function* sourcePaths(root: string, budget: { left: number; truncated: boolean }, directory = ''): AsyncGenerator<string> {
  const entries: Dirent[] = [];
  for await (const entry of await opendir(join(root, directory))) {
    if (--budget.left < 0) { budget.truncated = true; return; }
    entries.push(entry);
  }
  entries.sort((a, b) => compare(a.name, b.name));
  for (const entry of entries) {
    if (budget.left < 0) return;
    const path = directory ? `${directory}/${entry.name}` : entry.name;
    if (!isSafeRelativePath(path)) continue;
    if (entry.isDirectory() && !excludedPart(entry.name) && directory.split('/').length < 25 &&
      await realpath(join(root, path)).then(actual => inside(root, actual) && actual === join(root, path), () => false)) {
      yield* sourcePaths(root, budget, path);
    } else if (entry.isFile()) yield path;
  }
}

function manifestEvidence(text: string, packageName: string, name: string): string[] {
  try {
    const manifest = object(JSON.parse(text));
    const dependencies = { ...object(manifest?.dependencies), ...object(manifest?.devDependencies), ...object(manifest?.optionalDependencies) };
    const scripts = Object.entries(object(manifest?.scripts) ?? {}).sort(([a], [b]) => compare(a, b));
    const declared = Object.hasOwn(dependencies, packageName);
    const excerpts = scripts.flatMap(([key, value]) => typeof value === 'string' && value.split(/[\s/\\'";|&=]+/).some(word =>
      word === name || word === `${name}.cmd`) ? [`package.json scripts.${key}: ${value}`] : []);
    if (declared && manifest && Object.hasOwn(manifest, name)) excerpts.push(`package.json ${name}: ${JSON.stringify(manifest[name])}`);
    return excerpts;
  } catch { return []; }
}

function selectSpans(path: string, source: string, spans: EvidenceSpan[], limit: number, perFile: number, result: CallSiteEvidence): CallSite[] {
  const unique = new Map<string, CallSite>();
  for (const span of spans) {
    const snippet = excerpt(source, span, limit);
    if (snippet && !unique.has(snippet)) {
      if (unique.size === perFile) { result.truncated = true; break; }
      if (span.end - span.start > limit) result.truncated = true;
      unique.set(snippet, { path, line: span.line, kind: span.kind, snippet });
    }
  }
  return [...unique.values()];
}

interface ScanBatch {
  sites: CallSite[];
  references: number;
  usages: number;
  test: boolean;
  links?: Set<string> | undefined;
}

function collectSource(path: string, source: string, safe: string, packageName: string,
  limit: number, perFile: number, result: CallSiteEvidence): ScanBatch | undefined {
  const test = isTest(path);
  if (!source.includes(packageName) && !test) return undefined;
  const file = parseSource(path, safe);
  const usage = dependencyUsage(file, packageName, limit);
  const raw = safe !== source && source.includes(packageName) ? dependencyUsage(parseSource(path, source), packageName, limit) : usage;
  if (raw.references > usage.references || raw.usages > usage.usages) result.truncated = true;
  const behavior = test ? testEvidence(file, limit) : undefined;
  const spans = [...usage.spans.filter(span => span.kind === 'usage'), ...(behavior?.assertions ?? []),
    ...usage.spans.filter(span => span.kind === 'configuration' || span.kind === 'reference')];
  return { test, references: raw.references, usages: raw.usages, links: behavior?.imports,
    sites: selectSpans(path, safe, spans, limit, perFile, result) };
}

function selectDiverse(batches: ScanBatch[], result: CallSiteEvidence, remaining: number) {
  for (const kind of ['usage', 'assertion', 'configuration', 'tooling', 'reference'] as const) {
    const queues = batches.map(batch => batch.sites.filter(site => site.kind === kind)).filter(queue => queue.length);
    for (let round = 0; queues.some(queue => queue.length > round); round++) {
      for (const queue of queues) {
        const site = queue[round];
        if (!site) continue;
        if (remaining <= site.path.length) { result.truncated = true; continue; }
        const snippet = site.snippet.slice(0, remaining - site.path.length);
        if (snippet.length < site.snippet.length) result.truncated = true;
        result.callSites.push({ ...site, snippet });
        remaining -= site.path.length + snippet.length;
      }
    }
  }
}

export async function scanPackageCallSites(worktreePath: string, packageName: string, options: ScanOptions = {}): Promise<CallSiteEvidence> {
  if (!isPackageName(packageName)) throw new Error('Invalid package name for call-site scan');
  if (!await lstat(worktreePath).then(entry => entry.isDirectory(), () => false)) throw new Error('Could not scan worktree source files');
  const root = await realpath(worktreePath);
  const maxFiles = cap(options.maxFiles, 2_000, 10_000);
  const maxFileBytes = cap(options.maxFileBytes, 262_144, 1_048_576);
  const perFile = cap(options.maxSnippetsPerFile, 6, 30);
  const limit = cap(options.maxSnippetChars, 450, 2_000);
  const redactEnvironment = credentialRedactor();
  const redact = (text: string) => redactEvidenceText(redactEnvironment(options.redact?.(text) ?? text));
  // Scanning reads only the checkout. The later execution boundary verifies effective npm configuration.
  const testRunner = await detectTestRunner(root, { ...options, verifyNpmRoot: async (cwd, _file, noWorkspaces) => {
    const manifest = object(JSON.parse(await readBounded(join(cwd, 'package.json'), 262_144) ?? 'null'));
    return Boolean(manifest && (noWorkspaces || !manifest.workspaces));
  } });
  const result: CallSiteEvidence = { affectedFiles: [], callSites: [], testFiles: [], testRunner, truncated: false };
  const batches = new Map<string, ScanBatch>();
  const walk = { left: 30_000, truncated: false };
  const name = packageName.split('/').at(-1)!.toLowerCase();
  let scanned = 0;
  let remainingBytes = 32 * 1024 * 1024;
  try {
    for await (const path of sourcePaths(root, walk)) {
      const file = path.split('/').at(-1)!;
      if (/^(?:\.env(?:$|[._-]|rc)|\.npmrc$|\.netrc$|credentials?\.)/i.test(file)) continue;
      const config = toolingConfig(path, name);
      if (!config && file !== 'package.json' && (!sourceFile.test(file) || generatedFile.test(file) || excludedPart(file))) continue;
      if (options.trackedFiles && !options.trackedFiles.has(path)) continue;
      if (++scanned > maxFiles || remainingBytes <= 0) { result.truncated = true; break; }
      const fullPath = join(root, path);
      if (redact(path) !== path || await realpath(fullPath).catch(() => undefined) !== fullPath) { result.truncated = true; continue; }
      const source = await readBounded(fullPath, Math.min(maxFileBytes, remainingBytes));
      if (source === undefined) { result.truncated = true; continue; }
      remainingBytes -= Buffer.byteLength(source);
      if (config || file === 'package.json') {
        const snippets = config ? [source] : manifestEvidence(source, packageName, name);
        if (!snippets.length) continue;
        const safe = snippets.map(redact);
        if (safe.length > perFile || safe.some(snippet => snippet.length > limit)) result.truncated = true;
        batches.set(path, { references: 0, usages: 0, test: false,
          sites: safe.slice(0, perFile).map(snippet => ({ path, line: 1, kind: 'tooling', snippet: snippet.slice(0, limit) })) });
      } else {
        const batch = collectSource(path, source, redact(source), packageName, limit, perFile, result);
        if (batch) batches.set(path, batch);
      }
    }
  } catch { throw new Error('Could not scan worktree source files'); }
  const affected = new Set([...batches].filter(([, batch]) => batch.references || batch.sites.some(site => site.kind === 'tooling')).map(([path]) => path));
  const relevant = [...batches].filter(([path, batch]) => affected.has(path) ||
    (batch.sites.some(site => site.kind === 'assertion') && [...batch.links ?? []].some(link => compatibleTestImport(path, link, affected))));
  result.affectedFiles = [...affected];
  result.testFiles = relevant.filter(([, batch]) => batch.test).map(([path]) => path);
  result.referenceCount = relevant.reduce((sum, [, batch]) => sum + batch.references, 0);
  result.usageCount = relevant.reduce((sum, [, batch]) => sum + batch.usages, 0);
  result.applicationFileCount = relevant.filter(([, batch]) => !batch.test && batch.references > 0).length;
  result.relevantTestFileCount = result.testFiles.length;
  result.truncated ||= walk.truncated;
  selectDiverse(relevant.map(([, batch]) => batch), result, cap(options.maxTotalChars, 12_000, 40_000));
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
