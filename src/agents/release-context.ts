import { requireSafeTls } from '../config/tls-policy.js';
import { upgradeDifference, isPackageName } from '../engine/upgrade-identity.js';
import { cap, credentialRedactor, isCommit, object } from './analyst-safety.js';

export type ReleaseIssue = 'invalid-range' | 'policy-disabled' | 'repository-missing' | 'repository-unsupported'
  | 'request-failed' | 'rate-limited' | 'no-matching-releases' | 'incomplete' | 'truncated';
export interface ReleaseContext {
  notes: string[];
  warnings: string[];
  issues: ReleaseIssue[];
  registryRetrieved: boolean;
  repository?: string;
  source?: 'releases' | 'changelog';
  matched: number;
  targetCovered?: boolean;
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
  'no-matching-releases': 'No matching release notes or version-pinned changelog sections were found.',
  incomplete: 'Release evidence is incomplete; some notes, pages, or fallback sources could not be collected.',
  truncated: 'Release evidence exceeded a response or planning-packet limit.',
};
class ReleaseRequestError extends Error {
  constructor(readonly kind: 'not-found' | 'rate-limited' | 'truncated' | 'request-failed') { super(kind); }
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
  const match = /^(?:git\+)?(?:https|git):\/\/github\.com\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,99})\/([A-Za-z0-9_-][A-Za-z0-9._-]{0,103})$/i.exec(raw);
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
    throw new ReleaseRequestError(limited ? 'rate-limited' : response.status === 404 ? 'not-found' : 'request-failed');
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
  return async (url, accept = 'application/json', limit = 2_000_000) => {
    requireSafeTls();
    if (![registry, githubApi].includes(url.origin) || url.username || url.password || url.hash) throw new ReleaseRequestError('request-failed');
    const headers = new Headers({ Accept: accept });
    if (access === undefined && githubToken && url.origin === githubApi) headers.set('Authorization', `Bearer ${githubToken}`);
    const candidate = candidateBudget.getStore();
    candidate?.checkpoint();
    const signal = combineSignals(AbortSignal.timeout(cap(timeoutMs, 10_000, 30_000)), candidate?.signal)!;
    return boundedRead(signal, async () => boundedBody(await fetchImpl(url, { method: 'GET', headers, credentials: 'omit', redirect: 'error', signal }), limit));
  };
}

function stripTag(tag: string): string { return tag.startsWith('v') ? tag.slice(1) : tag; }

async function releases(request: Request, repo: string, inRange: InRange, issues: Set<ReleaseIssue>): Promise<string[]> {
  const notes: string[] = [];
  for (let page = 1; page <= 3; page += 1) {
    try {
      const raw: unknown = JSON.parse(await request(new URL(`/repos/${repo}/releases?per_page=50&page=${page}`, githubApi)));
      if (!Array.isArray(raw)) throw new ReleaseRequestError('request-failed');
      for (const item of raw as unknown[]) {
        const release = object(item);
        const tag = release?.tag_name;
        const body = release?.body;
        if (release?.draft === true || typeof tag !== 'string' || !inRange(stripTag(tag))) continue;
        if (typeof body !== 'string' || !body.trim()) issues.add('incomplete');
        else notes.push(`${tag}\n${body}`);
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
  return stripTag(start.split(/[\s\]]/, 1)[0] ?? '');
}

function changelogSections(text: string, inRange: InRange): string[] {
  const sections: string[] = [];
  let active: string[] | undefined;
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    const version = headingVersion(line, lines[index + 1]);
    if (version && upgradeDifference('0.0.0-0', version)) {
      if (active) sections.push(active.join('\n').trim());
      active = inRange(version) ? [] : undefined;
    }
    active?.push(line);
  }
  if (active) sections.push(active.join('\n').trim());
  return sections;
}

async function changelog(request: Request, repo: string, refs: string[], inRange: InRange, issues: Set<ReleaseIssue>): Promise<string[]> {
  for (const ref of refs) {
    for (const file of ['CHANGELOG.md', 'HISTORY.md']) {
      const url = new URL(`/repos/${repo}/contents/${file}`, githubApi);
      url.searchParams.set('ref', ref);
      try {
        const notes = changelogSections(await request(url, 'application/vnd.github.raw+json', 524_288), inRange);
        if (notes.length) return notes;
      } catch (error) {
        if (error instanceof ReleaseRequestError && error.kind === 'not-found') continue;
        const issue = requestIssue(error);
        issues.add(issue);
        if (issue === 'rate-limited') return [];
      }
    }
  }
  return [];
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

function mentionsTarget(notes: string[], version: string): boolean {
  const target = version.split('+', 1)[0];
  return notes.some(note => {
    const line = note.split('\n', 1)[0] ?? '';
    return (headingVersion(line, '===') ?? stripTag(line)).split('+', 1)[0] === target;
  });
}

import { boundedRead, candidateBudget, combineSignals } from '../execution-budget.js';

export async function fetchReleaseContext(packageName: string, currentVersion: string, targetVersion: string, options: ReleaseContextOptions = {}): Promise<ReleaseContext> {
  const issues = new Set<ReleaseIssue>();
  const evidence: Omit<ReleaseContext, 'issues' | 'warnings'> = { notes: [], registryRetrieved: false, matched: 0 };
  const finish = (issue?: ReleaseIssue): ReleaseContext => {
    if (issue) issues.add(issue);
    return { ...evidence, issues: [...issues], warnings: [...issues].map(key => messages[key]) };
  };
  if (!isPackageName(packageName) || !upgradeDifference(currentVersion, targetVersion)) return finish('invalid-range');
  if (options.access === 'disabled' || (options.access === 'registry-fixture' && !options.fetchImpl)) return finish('policy-disabled');
  const request = createRequest(options);
  const redactKnown = credentialRedactor([options.githubToken]);
  const redact = (text: string) => redactKnown(options.redact?.(text) ?? text);
  const inRange: InRange = (version) => Boolean(upgradeDifference(currentVersion, version))
    && (version.split('+', 1)[0] === targetVersion.split('+', 1)[0] || Boolean(upgradeDifference(version, targetVersion)));
  try {
    const packagePath = `/${encodeURIComponent(packageName)}`;
    let meta: Record<string, unknown> | undefined;
    let target: Record<string, unknown> | undefined;
    if (options.access === 'public') {
      // The exact version endpoint avoids downloading an entire packument for a public lookup.
      target = object(JSON.parse(await request(new URL(`${packagePath}/${encodeURIComponent(targetVersion)}`, registry))));
      if (target?.name !== packageName || target.version !== targetVersion) return finish('request-failed');
    } else {
      meta = object(JSON.parse(await request(new URL(packagePath, registry), 'application/json', 8_000_000)));
      target = object(object(meta?.versions)?.[targetVersion]);
      if (!target || (target.version !== undefined && target.version !== targetVersion)
        || (meta?.name !== undefined && meta.name !== packageName)) return finish('request-failed');
    }
    evidence.registryRetrieved = true;
    const repository = target.repository ?? meta?.repository;
    if (repository == null) return finish('repository-missing');
    const repo = githubCoordinates(repository);
    if (!repo) return finish('repository-unsupported');
    // Never put redactor substitutions (or their original credential) in a request path.
    if (redact(repo) !== repo) return finish('repository-unsupported');
    evidence.repository = repo;
    if (options.access === 'registry-fixture') return finish('policy-disabled');
    let notes = await releases(request, repo, inRange, issues);
    let source: ReleaseContext['source'] = 'releases';
    if ((!mentionsTarget(notes, targetVersion) || issues.has('incomplete')) && !issues.has('rate-limited')) {
      const head = typeof target.gitHead === 'string' && isCommit(target.gitHead) ? target.gitHead : undefined;
      const refs = head ? [head, `v${targetVersion}`, targetVersion] : [`v${targetVersion}`, targetVersion];
      const sections = await changelog(request, repo, refs.filter(ref => redact(ref) === ref), inRange, issues);
      if (sections.length > notes.length || (!mentionsTarget(notes, targetVersion) && mentionsTarget(sections, targetVersion))) {
        notes = sections;
        source = 'changelog';
      }
    }
    if (!notes.length) return finish(issues.size ? 'incomplete' : 'no-matching-releases');
    evidence.source = source;
    evidence.matched = notes.length;
    evidence.targetCovered = mentionsTarget(notes, targetVersion);
    const sanitized = notes.map(redact);
    const maximum = cap(options.maxChars, 8_000, 40_000);
    const truncated = sanitized.length > 50 || sanitized.reduce((sum, note) => sum + note.length, 0) > maximum;
    evidence.notes = truncate(sanitized, maximum, options.access === 'public' && truncated);
    if (truncated) issues.add('truncated');
    if (issues.has('request-failed') || issues.has('rate-limited') || !evidence.targetCovered) issues.add('incomplete');
    return finish();
  } catch (error) { return finish(requestIssue(error)); }
}
