import { expect, it, vi } from 'vitest';
import { fetchReleaseContext } from '../src/agents/release-context.js';

const repo = 'https://github.com/example/widget';
const metadata = (repository?: string) => Response.json({ name: 'widget', version: '2.0.0', repository });
const lookup = (fetchImpl: typeof fetch) => fetchReleaseContext('widget', '1.0.0', '2.0.0', { access: 'public', fetchImpl });

it('uses anonymous bounded reads even when a publishing credential is present', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(metadata('git://github.com/example/widget.git'))
    .mockResolvedValueOnce(Response.json([{ tag_name: 'v2.0.0', body: 'Changes the result for empty input.' }]));
  const evidence = await fetchReleaseContext('widget', '1.0.0', '2.0.0', { access: 'public', fetchImpl, githubToken: 'not-for-public-lookup' });
  expect(evidence).toMatchObject({ repository: 'example/widget', registryRetrieved: true, source: 'releases', matched: 1, issues: [] });
  expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
    'https://registry.npmjs.org/widget/2.0.0', 'https://api.github.com/repos/example/widget/releases?per_page=50&page=1',
  ]);
  for (const [, init] of fetchImpl.mock.calls) {
    expect([...new Headers(init?.headers)]).toEqual([['accept', 'application/json']]);
    expect(init).toMatchObject({ method: 'GET', credentials: 'omit', redirect: 'error', signal: expect.any(AbortSignal) });
    expect(init?.body).toBeUndefined();
  }
});

it('preserves the default offline and registry-fixture boundary', async () => {
  const liveFetch = vi.spyOn(globalThis, 'fetch');
  try {
    const check = () => fetchReleaseContext('widget', '1.0.0', '2.0.0', { access: 'registry-fixture' });
    await expect(check()).resolves.toMatchObject({ issues: ['policy-disabled'], registryRetrieved: false });
    expect(liveFetch).not.toHaveBeenCalled();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ versions: { '2.0.0': { repository: repo } } }));
    await expect(fetchReleaseContext('widget', '1.0.0', '2.0.0', { access: 'registry-fixture', fetchImpl }))
      .resolves.toMatchObject({ issues: ['policy-disabled'], registryRetrieved: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
  } finally { liveFetch.mockRestore(); }
});

it.each([undefined, 'https://example.com/org/lib', 'https://user:pw@github.com/org/lib', 'https://github.com/org/lib?private=x',
  'https://github.com/org%2flib/project', 'http://github.com/org/lib', 'https://github.com:444/org/lib', 'https://github.com/x/../org/lib'])('does not contact an absent or unsafe repository: %s', async repository => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(metadata(repository));
  await expect(lookup(fetchImpl)).resolves.toMatchObject({ issues: [repository === undefined ? 'repository-missing' : 'repository-unsupported'], registryRetrieved: true });
  expect(fetchImpl).toHaveBeenCalledOnce();
});

it('distinguishes request failure, rate limiting, and a successful search with no matches', async () => {
  const failed = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(lookup(failed)).resolves.toMatchObject({ issues: ['request-failed'], registryRetrieved: false });
  const limited = vi.fn<typeof fetch>().mockResolvedValueOnce(metadata(repo))
    .mockResolvedValueOnce(new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
  await expect(lookup(limited)).resolves.toMatchObject({ issues: ['rate-limited', 'incomplete'], repository: 'example/widget' });
  expect(limited).toHaveBeenCalledTimes(2);
  const empty = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 404 }))
    .mockResolvedValueOnce(metadata(repo)).mockResolvedValueOnce(Response.json([]));
  await expect(lookup(empty)).resolves.toMatchObject({ issues: ['no-matching-releases'], matched: 0 });
});

it('does not follow redirects or parse a response above the byte limit', async () => {
  const redirected = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, {
    status: 302, headers: { location: 'https://unapproved.invalid/metadata' },
  }));
  await expect(lookup(redirected)).resolves.toMatchObject({ issues: ['request-failed'], registryRetrieved: false });
  expect(redirected).toHaveBeenCalledOnce();
  const oversized = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('x'.repeat(2_000_001)));
  await expect(lookup(oversized)).resolves.toMatchObject({ issues: ['truncated'], registryRetrieved: false });
  expect(oversized).toHaveBeenCalledOnce();
});

it('shares a bounded public evidence packet across several releases', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(metadata(repo)).mockResolvedValueOnce(Response.json([
    { tag_name: 'v2.0.0', body: 'target ' + 'x'.repeat(150) }, { tag_name: 'v1.5.0', body: 'middle ' + 'x'.repeat(150) },
  ]));
  const result = await fetchReleaseContext('widget', '1.0.0', '2.0.0', { access: 'public', fetchImpl, maxChars: 64 });
  expect(result).toMatchObject({ matched: 2, targetCovered: true, issues: ['truncated'] });
  expect(result.notes).toEqual([expect.stringContaining('target'), expect.stringContaining('middle')]);
  expect(result.notes.join('')).toHaveLength(64);
});

it('uses a pinned history file and reports excess evidence', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(metadata(repo)).mockResolvedValueOnce(Response.json([]))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response('2.0.0 / 2025-01-10\n==================\n\n- A real behavior change.\n\n1.0.0 / 2024-01-10\n==================\n- old'));
  const context = await fetchReleaseContext('widget', '1.0.0', '2.0.0', { access: 'public', fetchImpl, maxChars: 54 });
  expect(context).toMatchObject({ matched: 1, source: 'changelog', status: 'partial', issues: ['truncated'] });
  expect(context.notes.join('')).toHaveLength(54);
  expect(String(fetchImpl.mock.calls[3]?.[0])).toBe('https://api.github.com/repos/example/widget/contents/HISTORY.md?ref=v2.0.0');
});

it('merges package-specific release notes and a pinned monorepo changelog across majors', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ name: '@org/widget', version: '3.0.0', gitHead: 'a'.repeat(40),
      repository: { url: 'git+ssh://git@github.com/example/repo.git', directory: './packages/widget/' }, engines: { node: '>=22' } }))
    .mockResolvedValueOnce(Response.json([{ tag_name: '@org/widget@3.0.0', body: 'Target changes' },
      { tag_name: 'other@2.0.0', body: 'Unrelated package' }, { tag_name: 'v2.0.0', body: 'Ambiguous repository tag' }]))
    .mockResolvedValueOnce(new Response('## [2.0.0]\n- Prior major removes legacy output.\n## 1.0.0\n- old.'));
  const result = await fetchReleaseContext('@org/widget', '1.0.0', '3.0.0', { access: 'public', fetchImpl });
  expect(result).toMatchObject({ source: 'mixed', status: 'retrieved', targetCovered: true, coveredMajorBoundaries: ['2.0.0', '3.0.0'],
    missingMajorBoundaries: [], metadata: { nodeEngine: '>=22' }, matched: 2 });
  expect(String(fetchImpl.mock.calls[0]?.[0])).toContain('/%40org%2Fwidget/3.0.0');
  expect(String(fetchImpl.mock.calls[2]?.[0])).toContain(`/contents/packages/widget/CHANGELOG.md?ref=${'a'.repeat(40)}`);
  expect(result.notes.join()).not.toMatch(/Unrelated|Ambiguous/);
});

it('reports a known target without claiming the missing intermediate major is covered', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ name: 'widget', version: '3.0.0', repository: repo }))
    .mockResolvedValueOnce(Response.json([{ tag_name: 'widget-v3.0.0', body: 'Target change' }]));
  const result = await fetchReleaseContext('widget', '1.0.0', '3.0.0', { access: 'public', fetchImpl });
  expect(result).toMatchObject({ status: 'partial', targetCovered: true, coveredMajorBoundaries: ['3.0.0'],
    missingMajorBoundaries: ['2.0.0'], issues: ['incomplete'] });
  expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(16);
});

it('distinguishes authentication failures and network failures without echoing request errors', async () => {
  const auth = vi.fn<typeof fetch>().mockResolvedValueOnce(metadata(repo)).mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(lookup(auth)).resolves.toMatchObject({ status: 'authentication-failed', issues: ['authentication-failed', 'incomplete'] });
  expect(auth).toHaveBeenCalledTimes(2);
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error('private network error'));
  const result = await lookup(network);
  expect(result).toMatchObject({ status: 'network-failed', issues: ['network-failed'] });
  expect(JSON.stringify(result)).not.toContain('private network error');
});
