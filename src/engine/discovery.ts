import { parseUpgradeCandidate } from '../contracts/schemas.js';
import type { TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { runCommand } from './process-runner.js';
import { npmInspectionEnv, requireSafeNpm } from './npm-config.js';
import type { CommandRunner, ProcessResult } from './process-runner.js';
import { isPackageName, upgradeDifference, upgradeKey } from './upgrade-identity.js';

type JsonObject = Record<string, unknown>;
type NpmResult = Pick<ProcessResult, 'stdout' | 'stderr' | 'exitCode' | 'timedOut'>;
const rank = { major: 3, minor: 2, patch: 1 } as const;

function object(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

function hasNpmError(stderr: string): boolean {
  const errorLevel = /^(?:error|err!)\s/i;
  let followsNpm = false;
  // Retain line terminators so they still count as whitespace after a marker.
  for (const segment of stderr.split(/(?<=[\r\n\u2028\u2029])/)) {
    const line = segment.trimStart();
    if (!line) continue;
    if (/^error:\s/i.test(line) || (followsNpm && errorLevel.test(line))) return true;
    const prefix = /^npm\s+/i.exec(line)?.[0];
    if (prefix && errorLevel.test(line.slice(prefix.length))) return true;
    followsNpm = prefix?.length === line.length;
  }
  return false;
}

function readOutput(action: string, result: NpmResult): JsonObject {
  if (result.timedOut || result.exitCode === null) throw new Error(`npm ${action} did not finish`);
  if (hasNpmError(result.stderr)) {
    throw new Error(`npm ${action} reported a tool error (exit ${result.exitCode})`);
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    throw new Error(`npm ${action} returned invalid JSON (exit ${result.exitCode})`);
  }
  const parsed = object(value);
  const errorReport = parsed && Object.hasOwn(parsed, 'error') ? object(parsed.error) : undefined;
  if (!parsed || typeof errorReport?.code === 'string' || typeof errorReport?.summary === 'string' || typeof errorReport?.message === 'string') {
    throw new Error(`npm ${action} returned an invalid report (exit ${result.exitCode})`);
  }
  return parsed;
}

function linked(entry: JsonObject): boolean {
  return entry.link === true || entry.isLink === true || entry.type === 'link' || entry.type === 'workspace'
    || [entry.wanted, entry.resolved, entry.spec, entry.dependencySpec].some((value) =>
      typeof value === 'string' && /^(?:file|link|workspace):/.test(value));
}

function advisoryCount(entry: unknown): number {
  const via = object(entry)?.via;
  if (!Array.isArray(via)) return 0;
  const ids = new Set<string | number>();
  for (const item of via as unknown[]) {
    const source = object(item)?.source;
    if (typeof item === 'string' && item) ids.add(item);
    else if (typeof source === 'number' || typeof source === 'string') ids.add(source);
  }
  return ids.size;
}

function candidate(repoId: string, name: string, value: unknown, vulnerabilities: JsonObject): UpgradeCandidate | undefined {
  const entry = object(value);
  if (!entry || !isPackageName(name) || linked(entry)) return undefined;
  const { current, latest } = entry;
  const semverDiff = upgradeDifference(current, latest);
  if (!semverDiff || typeof current !== 'string' || typeof latest !== 'string') return undefined;
  const count = advisoryCount(Object.hasOwn(vulnerabilities, name) ? vulnerabilities[name] : undefined);
  return parseUpgradeCandidate({
    idempotencyKey: upgradeKey(repoId, name, latest), repoId, packageName: name,
    currentVersion: current, targetVersion: latest, semverDiff, advisoryCount: count,
    priorityScore: count * 4 + rank[semverDiff],
  }, `candidate ${name}`);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

export function compareCandidates(a: UpgradeCandidate, b: UpgradeCandidate): number {
  return b.priorityScore - a.priorityScore || compareText(a.packageName, b.packageName) || compareText(a.repoId, b.repoId);
}

export function parseDiscoveryOutputs(repo: Pick<TargetRepoConfig, 'id'>, outdated: NpmResult, audit: NpmResult): UpgradeCandidate[] {
  const packages = readOutput('outdated', outdated);
  const auditReport = readOutput('audit', audit);
  const vulnerabilities = object(auditReport.vulnerabilities);
  if (!vulnerabilities) throw new Error('npm audit report is missing its vulnerabilities object');
  return Object.entries(packages).flatMap(([name, value]) => {
    const upgrade = candidate(repo.id, name, value, vulnerabilities);
    return upgrade ? [upgrade] : [];
  }).sort(compareCandidates);
}

export async function discoverDependencies(repo: TargetRepoConfig, run: CommandRunner = runCommand): Promise<UpgradeCandidate[]> {
  const options = { cwd: repo.localPath, env: npmInspectionEnv(process.env) };
  await requireSafeNpm(options.cwd, options.env, run);
  const outdated = await run('npm', ['outdated', '--json', '--strict-ssl=true'], options);
  const audit = await run('npm', ['audit', '--json', '--strict-ssl=true'], options);
  return parseDiscoveryOutputs(repo, outdated, audit);
}
