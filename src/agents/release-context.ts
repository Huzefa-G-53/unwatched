import { requireSafeTls } from '../config/tls-policy.js';
import { upgradeDifference, isPackageName } from '../engine/upgrade-identity.js';
import { cap, credentialRedactor, isCommit, object } from './analyst-safety.js';

export interface ReleaseContext { notes: string[]; warnings: string[] }
export interface ReleaseContextOptions {
  githubToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxChars?: number;
  redact?: (text: string) => string;
}

const registry = 'https://registry.npmjs.org';
const githubApi = 'https://api.github.com';
const unavailable = 'Release context unavailable: upstream metadata or notes could not be retrieved.';
type Request = (url: URL, accept?: string, limit?: number) => Promise<string>;
type InRange = (version: string) => boolean;

function githubCoordinates(repository: unknown): string | undefined {
  const raw = typeof repository === 'string' ? repository : object(repository)?.url;
  if (typeof raw !== 'string' || raw.length > 512) return undefined;
  try {
    const url = new URL(raw.startsWith('git+') ? raw.slice(4) : raw);
    if (url.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash) return undefined;
    const parts = url.pathname.slice(1).replace(/\.git$/, '').split('/');
    if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/.test(part) || part.endsWith('.'))) return undefined;
    return parts.join('/');
  } catch { return undefined; }
}

async function boundedBody(response: Response, limit: number): Promise<string> {
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel();
    throw new Error(unavailable);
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
      if (consumed > limit) throw new Error(unavailable);
      chunks.push(decoder.decode(value, { stream: true }));
    }
  } finally { await reader.cancel().catch(() => undefined); }
}

function createRequest({ fetchImpl = fetch, githubToken, timeoutMs }: ReleaseContextOptions): Request {
  return async (url, accept = 'application/json', limit = 2_000_000) => {
    requireSafeTls();
    if (![registry, githubApi].includes(url.origin) || url.username || url.password) throw new Error(unavailable);
    const headers = new Headers({ Accept: accept });
    if (githubToken && url.origin === githubApi) headers.set('Authorization', `Bearer ${githubToken}`);
    const candidate = candidateBudget.getStore();
    candidate?.checkpoint();
    const signal = combineSignals(AbortSignal.timeout(cap(timeoutMs, 10_000, 30_000)), candidate?.signal)!;
    return boundedRead(signal, async () => boundedBody(await fetchImpl(url, { headers, redirect: 'error', signal }), limit));
  };
}

function stripTag(tag: string): string { return tag.startsWith('v') ? tag.slice(1) : tag; }

async function releases(request: Request, repo: string, inRange: InRange, redact: (value: string) => string): Promise<string[]> {
  const notes: string[] = [];
  for (let page = 1; page <= 3; page += 1) {
    const raw: unknown = JSON.parse(await request(new URL(`/repos/${repo}/releases?per_page=50&page=${page}`, githubApi)));
    if (!Array.isArray(raw)) throw new Error(unavailable);
    for (const item of raw as unknown[]) {
      const release = object(item);
      const tag = release?.tag_name;
      const body = release?.body;
      if (release?.draft === true || typeof tag !== 'string' || typeof body !== 'string' || !body.trim()) continue;
      if (inRange(stripTag(tag))) notes.push(redact(`${tag}\n${body}`));
    }
    if (raw.length < 50) break;
  }
  return notes;
}

function headingVersion(line: string): string | undefined {
  if (!line.startsWith('#')) return undefined;
  const heading = line.slice(line.lastIndexOf('#', 5) + 1).trimStart();
  const start = heading.startsWith('[') ? heading.slice(1) : heading;
  return stripTag(start.split(/[\s\]]/, 1)[0] ?? '');
}

function changelogSections(text: string, inRange: InRange): string[] {
  const sections: string[] = [];
  let active: string[] | undefined;
  for (const line of text.split('\n')) {
    const version = headingVersion(line);
    if (version && upgradeDifference('0.0.0-0', version)) {
      if (active) sections.push(active.join('\n').trim());
      active = inRange(version) ? [] : undefined;
    }
    active?.push(line);
  }
  if (active) sections.push(active.join('\n').trim());
  return sections;
}

async function changelog(request: Request, repo: string, refs: string[], inRange: InRange): Promise<string[]> {
  for (const ref of refs) {
    const url = new URL(`/repos/${repo}/contents/CHANGELOG.md`, githubApi);
    url.searchParams.set('ref', ref);
    try {
      const notes = changelogSections(await request(url, 'application/vnd.github.raw+json', 524_288), inRange);
      if (notes.length) return notes;
    } catch { /* Try another bounded, version-pinned ref. */ }
  }
  return [];
}

function truncate(notes: string[], maximum: number): string[] {
  const bounded: string[] = [];
  let remaining = maximum;
  for (const note of notes) {
    bounded.push(note.slice(0, remaining));
    remaining -= note.length;
    if (remaining <= 0) break;
  }
  return bounded;
}

import { boundedRead, candidateBudget, combineSignals } from '../execution-budget.js';

export async function fetchReleaseContext(packageName: string, currentVersion: string, targetVersion: string, options: ReleaseContextOptions = {}): Promise<ReleaseContext> {
  const empty = (warning: string): ReleaseContext => ({ notes: [], warnings: [warning] });
  if (!isPackageName(packageName) || !upgradeDifference(currentVersion, targetVersion)) return empty('Release context skipped: invalid package or version range.');
  const request = createRequest(options);
  const redactKnown = credentialRedactor([options.githubToken]);
  const redact = (text: string) => redactKnown(options.redact?.(text) ?? text);
  const inRange: InRange = (version) => Boolean(upgradeDifference(currentVersion, version))
    && (version.split('+', 1)[0] === targetVersion.split('+', 1)[0] || Boolean(upgradeDifference(version, targetVersion)));
  try {
    const meta = object(JSON.parse(await request(new URL(`/${encodeURIComponent(packageName)}`, registry), 'application/json', 8_000_000)));
    const target = object(object(meta?.versions)?.[targetVersion]);
    if (!target || (target.version !== undefined && target.version !== targetVersion)
      || (meta?.name !== undefined && meta.name !== packageName)) return empty(unavailable);
    const repo = githubCoordinates(target.repository ?? meta?.repository);
    if (!repo) return empty('Release context skipped: no supported GitHub repository found.');
    const notes = await releases(request, repo, inRange, redact).catch(() => []);
    const head = typeof target.gitHead === 'string' && isCommit(target.gitHead) ? target.gitHead : undefined;
    const result = notes.length ? notes : (await changelog(request, repo, head ? [head, `v${targetVersion}`, targetVersion] : [`v${targetVersion}`, targetVersion], inRange)).map(redact);
    return result.length ? { notes: truncate(result, cap(options.maxChars, 8_000, 40_000)), warnings: [] } : empty(unavailable);
  } catch { return empty(unavailable); }
}
