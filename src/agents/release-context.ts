import { requireSafeTls } from '../config/tls-policy.js';
import { upgradeDifference, isPackageName } from '../engine/upgrade-identity.js';
import { boundedRead, candidateBudget, combineSignals } from '../execution-budget.js';
import { cap, credentialRedactor, isCommit, object, redactEvidenceText } from './analyst-safety.js';

export type ReleaseIssue = 'invalid-range' | 'policy-disabled' | 'repository-missing' | 'repository-unsupported'
  | 'request-failed' | 'network-failed' | 'authentication-failed' | 'rate-limited' | 'no-matching-releases' | 'incomplete' | 'truncated';
export interface ReleaseContext {
  notes: string[];
  warnings: string[];
  issues: ReleaseIssue[];
  registryRetrieved: boolean;
  repository?: string;
  source?: 'releases' | 'changelog' | 'mixed';
  status: 'retrieved' | 'partial' | 'not-published' | 'unsupported' | 'disabled' | 'failed' | 'rate-limited' | 'authentication-failed' | 'network-failed';
  matched: number;
  targetCovered: boolean;
  coveredMajorBoundaries: string[];
  missingMajorBoundaries: string[];
  majorRangeCapped: boolean;
  metadata?: { nodeEngine?: string; deprecated?: string };
}
export interface ReleaseContextOptions {
  access?: 'disabled' | 'registry-fixture' | 'public';
  githubToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxChars?: number;
  redact?: (text: string) => string;
}

const registry = 'https://registry.npmjs.org';
const githubApi = 'https://api.github.com';
const messages: Record<ReleaseIssue, string> = {
  'invalid-range': 'Release research skipped: invalid package or version range.',
  'policy-disabled': 'Upstream release research is disabled by policy.',
  'repository-missing': 'Registry metadata did not identify an upstream repository.',
  'repository-unsupported': 'Registry metadata did not identify a supported public GitHub repository.',
  'request-failed': 'An upstream release research request failed or returned invalid data.',
  'rate-limited': 'An upstream release research request was rate-limited.',
  'authentication-failed': 'An upstream release research request was denied or authentication failed.',
  'network-failed': 'An upstream release research request timed out or could not reach its source.',
  'no-matching-releases': 'No matching release notes or version-pinned changelog sections were found.',
  incomplete: 'Release evidence is incomplete; some notes, pages, or fallback sources could not be collected.',
  truncated: 'Release evidence exceeded a response or planning-packet limit.',
};
class ReleaseRequestError extends Error {
  constructor(readonly kind: 'not-found' | 'rate-limited' | 'truncated' | 'request-failed' | 'authentication-failed' | 'network-failed') { super(kind); }
}
function requestIssue(error: unknown): ReleaseIssue {
  return error instanceof ReleaseRequestError && error.kind !== 'not-found' ? error.kind : 'request-failed';
}
type Request = (url: URL, accept?: string, limit?: number) => Promise<string>;
type InRange = (version: string) => boolean;

function githubCoordinates(repository: unknown): string | undefined {
  const raw = typeof repository === 'string' ? repository : object(repository)?.url;
  if (typeof raw !== 'string' || raw.length > 512) return undefined;
  // Legacy git:// coordinates are identifiers only. All requests still go to the HTTPS API.
  const match = /^(?:(?:git\+)?(?:https|git):\/\/github\.com\/|(?:git\+)?ssh:\/\/git@github\.com\/|git@github\.com:|github:)([A-Za-z0-9_-][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,103})\/?$/i.exec(raw);
  const owner = match?.[1];
  const name = match?.[2]?.replace(/\.git$/i, '');
  if (!owner || !name || name.length > 100 || owner.endsWith('.') || name.endsWith('.')) return undefined;
  return `${owner}/${name}`;
}

async function boundedBody(response: Response, limit: number): Promise<string> {
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel();
    const limited = response.status === 429 || (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')));
    throw new ReleaseRequestError(limited ? 'rate-limited' : response.status === 404 ? 'not-found' :
      [401, 403].includes(response.status) ? 'authentication-failed' : 'request-failed');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let consumed = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return chunks.join('') + decoder.decode();
      consumed += value.byteLength;
      if (consumed > limit) throw new ReleaseRequestError('truncated');
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

function createRequest({ fetchImpl = fetch, githubToken, timeoutMs, access }: ReleaseContextOptions): Request {
  const overall = AbortSignal.timeout(18_000);
  let requests = 0;
  return async (url, accept = 'application/json', limit = 2_000_000) => {
    if (++requests > 16) throw new ReleaseRequestError('truncated');
    requireSafeTls();
    if (![registry, githubApi].includes(url.origin) || url.username || url.password || url.hash) throw new ReleaseRequestError('request-failed');
    const headers = new Headers({ Accept: accept });
    if (access === undefined && githubToken && url.origin === githubApi) headers.set('Authorization', `Bearer ${githubToken}`);
    const candidate = candidateBudget.getStore();
    candidate?.checkpoint();
    const signal = combineSignals(overall, AbortSignal.timeout(cap(timeoutMs, 4_000, 10_000)), candidate?.signal)!;
    try {
      return await boundedRead(signal, async () => boundedBody(await fetchImpl(url,
        { method: 'GET', headers, credentials: 'omit', redirect: 'error', signal }), limit));
    } catch (error) {
      if (error instanceof ReleaseRequestError) throw error;
      throw new ReleaseRequestError('network-failed');
    }
  };
}

type Note = { version: string; text: string; source: 'releases' | 'changelog' };

function versionParser(packageName: string, directory?: string) {
  const names = [packageName, packageName.split('/').at(-1)!, ...(directory ? [directory] : [])];
  const prefixes = names.flatMap(name => ['@', '-', '/'].map(separator => name + separator));
  return (tag: string, allowBare = !directory): string | undefined => {
    const prefix = prefixes.find(value => tag.startsWith(value));
    const version = (prefix ? tag.slice(prefix.length) : allowBare ? tag : '').replace(/^v(?=\d)/i, '');
    return upgradeDifference('0.0.0-0', version) ? version.split('+', 1)[0] : undefined;
  };
}

type ParseVersion = ReturnType<typeof versionParser>;
function stopFallback(issues: Set<ReleaseIssue>): boolean {
  return issues.has('rate-limited') || issues.has('authentication-failed') || issues.has('network-failed');
}

async function releases(request: Request, repo: string, parseVersion: ParseVersion, inRange: InRange,
  issues: Set<ReleaseIssue>): Promise<Note[]> {
  const notes: Note[] = [];
  for (let page = 1; page <= 3; page += 1) {
    try {
      const raw: unknown = JSON.parse(await request(new URL(`/repos/${repo}/releases?per_page=50&page=${page}`, githubApi)));
      if (!Array.isArray(raw)) throw new ReleaseRequestError('request-failed');
      for (const item of raw as unknown[]) {
        const release = object(item);
        const tag = release?.tag_name;
        const body = release?.body;
        const version = typeof tag === 'string' ? parseVersion(tag) : undefined;
        if (release?.draft === true || !version || !inRange(version)) continue;
        if (typeof body !== 'string' || !body.trim()) issues.add('incomplete');
        else notes.push({ version, text: `${tag}\n${body}`, source: 'releases' });
      }
      if (raw.length < 50) break;
      if (page === 3) issues.add('incomplete');
    } catch (error) {
      issues.add(requestIssue(error));
      break;
    }
  }
  return notes;
}

function headingVersion(line: string, underline: string | undefined): string | undefined {
  const heading = /^#{1,6}\s+(.+)$/.exec(line)?.[1] ?? (/^(?:={3,}|-{3,})\s*$/.test(underline ?? '') ? line : undefined);
  if (!heading) return undefined;
  const start = heading.trimStart().replace(/^\[/, '');
  return start.split(/[\s\]]/, 1)[0];
}

function changelogSections(text: string, parseVersion: ParseVersion, inRange: InRange, allowBare: boolean): Note[] {
  const sections: Note[] = [];
  let active: { version: string; lines: string[] } | undefined;
  const finish = () => {
    if (active && active.lines.slice(1).some((line) => line.trim() && !/^[-=\s]+$/.test(line))) {
      sections.push({ version: active.version, text: active.lines.join('\n').trim(), source: 'changelog' });
    }
  };
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    const tag = headingVersion(line, lines[index + 1]);
    const version = tag ? parseVersion(tag, allowBare) : undefined;
    if (tag && (version || parseVersion(tag, true) || /(?:^|[@/])v?\d+\.\d+\.\d/.test(tag) || /^unreleased$/i.test(tag))) {
      finish();
      active = version && inRange(version) ? { version, lines: [] } : undefined;
    }
    active?.lines.push(line);
  }
  finish();
  return sections;
}

async function changelog(request: Request, repo: string, refs: string[], directory: string | undefined,
  parseVersion: ParseVersion, inRange: InRange, wanted: ReadonlySet<string>, issues: Set<ReleaseIssue>): Promise<Note[]> {
  const collected = new Map<string, Note>();
  const files = ['CHANGELOG.md', 'HISTORY.md'];
  const paths = directory ? [...files.map(file => `${directory}/${file}`), ...files] : files;
  for (const ref of refs) {
    for (const path of paths) {
      const url = new URL(`/repos/${repo}/contents/${path}`, githubApi);
      url.searchParams.set('ref', ref);
      try {
        const notes = changelogSections(await request(url, 'application/vnd.github.raw+json', 524_288),
          parseVersion, inRange, !directory || path.startsWith(`${directory}/`));
        for (const note of notes) if (!collected.has(note.version)) collected.set(note.version, note);
        if ([...wanted].every(version => collected.has(version))) return [...collected.values()];
      } catch (error) {
        if (error instanceof ReleaseRequestError && error.kind === 'not-found') continue;
        issues.add(requestIssue(error));
        if (stopFallback(issues) || issues.has('truncated')) return [...collected.values()];
      }
    }
  }
  return [...collected.values()];
}

function truncate(notes: string[], maximum: number, spread: boolean): string[] {
  const bounded: string[] = [];
  let remaining = maximum;
  const selected = notes.slice(0, Math.min(50, maximum));
  for (const [index, note] of selected.entries()) {
    const share = spread ? Math.floor(remaining / (selected.length - index)) : remaining;
    const excerpt = note.slice(0, share);
    bounded.push(excerpt);
    remaining -= excerpt.length;
    if (remaining <= 0) break;
  }
  return bounded;
}

function majorBoundaries(current: string, target: string, inRange: InRange) {
  const first = BigInt(current.split('.')[0]!) + 1n;
  const last = BigInt(target.split('.')[0]!);
  const boundaries: string[] = [];
  for (let major = first; major <= last && major < first + 12n; major++) {
    const version = `${major}.0.0`;
    if (inRange(version)) boundaries.push(version);
  }
  return { boundaries, capped: last >= first + 12n };
}

function retrievalStatus(matched: number, issues: Set<ReleaseIssue>): ReleaseContext['status'] {
  if (matched) return issues.size ? 'partial' : 'retrieved';
  if (issues.has('rate-limited')) return 'rate-limited';
  if (issues.has('authentication-failed')) return 'authentication-failed';
  if (issues.has('network-failed')) return 'network-failed';
  if (issues.has('policy-disabled')) return 'disabled';
  if (issues.has('repository-unsupported') || issues.has('repository-missing')) return 'unsupported';
  if (issues.has('no-matching-releases')) return 'not-published';
  return issues.has('truncated') || issues.has('incomplete') ? 'partial' : 'failed';
}

export async function fetchReleaseContext(packageName: string, currentVersion: string, targetVersion: string, options: ReleaseContextOptions = {}): Promise<ReleaseContext> {
  const issues = new Set<ReleaseIssue>();
  const evidence: Omit<ReleaseContext, 'issues' | 'warnings' | 'status'> = {
    notes: [], registryRetrieved: false, matched: 0, targetCovered: false, coveredMajorBoundaries: [], missingMajorBoundaries: [], majorRangeCapped: false,
  };
  const finish = (issue?: ReleaseIssue): ReleaseContext => {
    if (issue) issues.add(issue);
    return { ...evidence, status: retrievalStatus(evidence.matched, issues), issues: [...issues], warnings: [...issues].map(key => messages[key]) };
  };
  if (!isPackageName(packageName) || !upgradeDifference(currentVersion, targetVersion)) return finish('invalid-range');
  const targetTag = targetVersion.split('+', 1)[0]!;
  const inRange: InRange = (version) => Boolean(upgradeDifference(currentVersion, version))
    && (version === targetTag || Boolean(upgradeDifference(version, targetVersion)));
  const { boundaries, capped } = majorBoundaries(currentVersion, targetVersion, inRange);
  evidence.missingMajorBoundaries = boundaries;
  evidence.majorRangeCapped = capped;
  if (options.access === 'disabled' || (options.access === 'registry-fixture' && !options.fetchImpl)) return finish('policy-disabled');
  const request = createRequest(options);
  const redactKnown = credentialRedactor([options.githubToken]);
  const redact = (text: string) => redactEvidenceText(redactKnown(options.redact?.(text) ?? text));
  try {
    const packagePath = `/${encodeURIComponent(packageName)}`;
    let meta: Record<string, unknown> | undefined;
    let target: Record<string, unknown> | undefined;
    if (options.access === 'public' || (!options.access && !options.fetchImpl)) {
      // Live lookups need only one manifest; keep the legacy injected packument fixture path.
      target = object(JSON.parse(await request(new URL(`${packagePath}/${encodeURIComponent(targetVersion)}`, registry))));
      if (target?.name !== packageName || target.version !== targetVersion) return finish('request-failed');
    } else {
      meta = object(JSON.parse(await request(new URL(packagePath, registry), 'application/json', 8_000_000)));
      target = object(object(meta?.versions)?.[targetVersion]);
      if (!target || (target.version !== undefined && target.version !== targetVersion)
        || (meta?.name !== undefined && meta.name !== packageName)) return finish('request-failed');
    }
    evidence.registryRetrieved = true;
    const node = object(target.engines)?.node;
    const deprecated = target.deprecated;
    if (typeof node === 'string' || typeof deprecated === 'string') evidence.metadata = {
      ...(typeof node === 'string' ? { nodeEngine: redact(node).slice(0, 240) } : {}),
      ...(typeof deprecated === 'string' ? { deprecated: redact(deprecated).slice(0, 450) } : {}),
    };
    const repository = target.repository ?? meta?.repository;
    if (repository == null) return finish('repository-missing');
    const repo = githubCoordinates(repository);
    if (!repo) return finish('repository-unsupported');
    // Never put redactor substitutions (or their original credential) in a request path.
    if (redact(repo) !== repo) return finish('repository-unsupported');
    evidence.repository = repo;
    if (options.access === 'registry-fixture') return finish('policy-disabled');
    const hint = object(repository)?.directory;
    const relativeDirectory = typeof hint === 'string' ? hint.replace(/^\.\//, '').replace(/\/$/, '') : '';
    const directory = relativeDirectory && relativeDirectory.length <= 240 && relativeDirectory.split('/').every(part =>
      /^[a-z0-9_@][a-z0-9_.@-]*$/i.test(part)) && redact(relativeDirectory) === relativeDirectory ? relativeDirectory : undefined;
    if (hint && hint !== '.' && !directory) return finish('repository-unsupported');
    const parseVersion = versionParser(packageName, directory);
    const releaseNotes = await releases(request, repo, parseVersion, inRange, issues);
    const byVersion = new Map<string, Note>();
    for (const note of releaseNotes) if (!byVersion.has(note.version)) byVersion.set(note.version, note);
    const priority = [...new Set([targetTag, ...boundaries])];
    const missing = new Set(priority.filter(version => !byVersion.has(version)));
    if (missing.size && !stopFallback(issues)) {
      const head = typeof target.gitHead === 'string' && isCommit(target.gitHead) ? target.gitHead : undefined;
      const short = packageName.split('/').at(-1)!;
      const refs = [...(head ? [head] : []), ...(directory ? [`${packageName}@${targetTag}`, `${short}@${targetTag}`] : []), `v${targetTag}`, targetTag];
      const sections = await changelog(request, repo, [...new Set(refs)].filter(ref => redact(ref) === ref),
        directory, parseVersion, inRange, missing, issues);
      for (const note of sections) if (!byVersion.has(note.version)) byVersion.set(note.version, note);
    }
    if (!byVersion.size) return finish(issues.size ? 'incomplete' : 'no-matching-releases');
    const notes = [...byVersion.values()].sort((a, b) => {
      const rank = (version: string) => priority.includes(version) ? priority.indexOf(version) : priority.length;
      return rank(a.version) - rank(b.version) || (upgradeDifference(a.version, b.version) ? 1 : upgradeDifference(b.version, a.version) ? -1 : 0);
    });
    evidence.matched = notes.length;
    const maximum = cap(options.maxChars, 8_000, 8_000);
    const sanitized = notes.slice(0, 50).map(note => redact(note.text));
    const truncated = notes.length > 50 || sanitized.reduce((sum, note) => sum + note.length, 0) > maximum;
    evidence.notes = truncate(sanitized, maximum, options.access === 'public' && truncated);
    // Count coverage only for delivered excerpts that include more than a heading.
    const delivered = notes.filter((note, index) => {
      const excerpt = evidence.notes[index];
      return excerpt?.split('\n').slice(1).some(line => /[\p{L}\p{N}]/u.test(line)) && redact(note.version) === note.version;
    });
    const sources = new Set(delivered.map(note => note.source));
    if (sources.size) evidence.source = sources.size > 1 ? 'mixed' : delivered[0]!.source;
    evidence.targetCovered = delivered.some(note => note.version === targetTag);
    evidence.coveredMajorBoundaries = boundaries.filter(version => delivered.some(note => note.version === version));
    evidence.missingMajorBoundaries = boundaries.filter(version => !evidence.coveredMajorBoundaries.includes(version));
    if (truncated) issues.add('truncated');
    if (!evidence.targetCovered || evidence.missingMajorBoundaries.length || capped || issues.has('request-failed') || stopFallback(issues)) issues.add('incomplete');
    return finish();
  } catch (error) { return finish(requestIssue(error)); }
}
