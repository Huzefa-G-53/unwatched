import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { collectSonarRiskNotes } from '../src/agents/analyst-context.js';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { createSonarQubeClient } from '../src/integrations/sonarqube-client.js';
import { runCli } from '../src/cli.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';

const candidate = { repoId: 'fixture', packageName: 'widget', currentVersion: '1.0.0', targetVersion: '2.0.0',
  semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 1, idempotencyKey: upgradeKey('fixture', 'widget', '2.0.0') };
const secrets = { GITHUB_TOKEN: 'fixture-github-private-72', SONAR_TOKEN: 'fixture-sonar-private-54', NIGHTSHIFT_LLM_API_KEY: 'fixture-model-private-93' };

async function fixture<T>(exercise: (cwd: string) => Promise<T>) {
  const cwd = await mkdtemp(join(tmpdir(), 'nightshift-cli-sonar-'));
  try {
    const path = join(cwd, 'target');
    await mkdir(path);
    await engineerGit(path, 'init', '-b', 'main');
    await writeFile(join(path, 'app.js'), "const widget = require('widget');\nmodule.exports = widget;\n");
    await writeFile(join(path, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test' } }));
    await writeFile(join(path, 'package-lock.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', lockfileVersion: 3,
      packages: { '': { name: 'fixture', version: '1.0.0' } } }));
    await engineerGit(path, 'add', '.');
    await engineerGit(path, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'baseline');
    await writeFile(join(cwd, 'repos.json'), JSON.stringify([{ id: 'fixture', name: 'Fixture', localPath: path,
      repoUrl: 'https://github.com/fixture/widget-app', baseBranch: 'main', testCommand: 'node --test',
      sonarProjectKey: 'fixture-repo-sonar', maxOpenPrs: 1 }]));
    return await exercise(cwd);
  } finally { await rm(cwd, { recursive: true, force: true }); }
}

function chat(content: string, stream: boolean) {
  const common = { id: 'fixture', choices: [{ index: 0, finish_reason: 'stop',
    ...(stream ? { delta: { content } } : { message: { role: 'assistant', content } }) }] };
  return stream ? new Response(`data: ${JSON.stringify(common)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } }) : Response.json(common);
}

async function assertNoSecrets(path: string): Promise<void> {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const target = join(path, entry.name);
    if (entry.isDirectory()) await assertNoSecrets(target);
    else if (entry.isFile()) {
      const bytes = await readFile(target);
      for (const secret of Object.values(secrets)) expect(bytes.includes(secret)).toBe(false);
    }
  }
}

it.each(['publish', 'local-only', 'public research'])('uses normal CLI client construction for Analyst evidence (%s)', mode => fixture(async cwd => {
  const localOnly = mode !== 'publish';
  const research = mode === 'public research';
  for (const [key, value] of Object.entries({ ...secrets, ...(research ? { GITHUB_TOKEN: '', SONAR_TOKEN: '' } : {}),
    SONAR_ORG: 'fixture-org', NIGHTSHIFT_LLM_MODEL: 'fixture',
    NIGHTSHIFT_LLM_BASE_URL: 'https://fixture-model.invalid/v1', OMEGA_STATE_DIR: join(cwd, 'omega') })) vi.stubEnv(key, value);
  const prompts: string[] = [];
  const endpoints: string[] = [];
  const request = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get('Authorization');
    if (url.origin === 'https://registry.npmjs.org' || url.origin === 'https://api.github.com') {
      if (!localOnly && url.origin === 'https://registry.npmjs.org') return Response.json({ versions: {} });
      expect(research).toBe(true);
      expect(auth).toBeNull();
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', credentials: 'omit' });
      expect(init?.body).toBeUndefined();
      endpoints.push(url.pathname);
      if (url.origin === 'https://registry.npmjs.org') return Response.json({ name: 'widget', version: '2.0.0', repository: 'https://github.com/fixture/upstream' });
      expect(url.pathname).toBe('/repos/fixture/upstream/releases');
      return Response.json([{ tag_name: 'v2.0.0', body: 'Upstream evidence: the widget now returns a queue handle.' }]);
    }
    if (url.origin === 'https://sonarcloud.io') {
      expect(localOnly).toBe(false);
      expect(auth).toBe(`Bearer ${secrets.SONAR_TOKEN}`);
      expect(url.searchParams.get('branch')).toBe('main');
      endpoints.push(url.pathname);
      if (url.pathname === '/api/measures/component') {
        expect(url.searchParams.get('component')).toBe('fixture-repo-sonar');
        return Response.json({ component: { measures: [{ metric: 'bugs', value: '3' }] } });
      }
      expect(url.pathname).toBe('/api/issues/search');
      expect(url.searchParams.get('componentKeys')).toBe('fixture-repo-sonar:app.js');
      expect(url.searchParams.get('organization')).toBe('fixture-org');
      return Response.json({ paging: { total: 1 }, issues: [{ key: 'fixture-finding', component: 'fixture-repo-sonar:app.js',
        line: 1, rule: 'javascript:test-rule', severity: 'MAJOR', message: `Real call-site evidence ${Object.values(secrets).join(' ')}` }] });
    }
    expect(url.origin).toBe('https://fixture-model.invalid');
    const body = String(init?.body);
    prompts.push(body);
    return chat(JSON.stringify({ idempotencyKey: candidate.idempotencyKey, affectedFiles: ['app.js'], sonarRiskNotes: [],
      breakingChanges: [], shouldDefer: true, deferReason: 'fixture stops after analysis' }), (JSON.parse(body) as { stream: boolean }).stream);
  });
  try {
    const args = ['run', ...(localOnly ? ['--local-only'] : []), ...(research ? ['--public-release-research'] : [])];
    const result = await runCli(args, cwd, async () => [candidate]);
    expect(result).toContain('Status: COMPLETED');
    expect(prompts).toHaveLength(1);
    if (research) {
      expect(endpoints).toEqual(['/widget/2.0.0', '/repos/fixture/upstream/releases']);
      expect(prompts[0]).toContain('the widget now returns a queue handle');
      const runId = /Run: ([\w-]+)/.exec(result ?? '')?.[1] ?? '';
      const shift = JSON.parse(await readFile(join(cwd, 'runs', runId, 'shift.json'), 'utf8'));
      expect(shift).toMatchObject({ mode: 'local-only', queue: [{ outcome: 'DEFERRED' }] });
    } else if (localOnly) {
      expect(endpoints).toEqual([]);
      expect(prompts[0]).toContain('policy-disabled');
    }
    else {
      expect(endpoints).toEqual(['/api/measures/component', '/api/issues/search']);
      expect(prompts[0]).toContain('SonarQube project bugs: 3.');
      expect(prompts[0]).toContain('Real call-site evidence');
    }
    for (const secret of Object.values(secrets)) expect(prompts[0]).not.toContain(secret);
    await assertNoSecrets(join(cwd, 'runs'));
    await assertNoSecrets(join(cwd, 'omega'));
  } finally { request.mockRestore(); vi.unstubAllEnvs(); }
}), 90_000);

it('distinguishes missing Sonar configuration, unavailable analysis, request failure and genuine zero findings', async () => {
  const repo = { id: 'fixture', name: 'Fixture', localPath: '.', repoUrl: 'https://github.com/fixture/widget-app', baseBranch: 'develop',
    testCommand: 'node --test', sonarProjectKey: 'fixture-repo-sonar', maxOpenPrs: 1 };
  const client = (status: number) => createSonarQubeClient({ fetchImpl: async input => {
    const url = new URL(String(input));
    expect(url.searchParams.get('branch')).toBe('develop');
    if (url.pathname === '/api/measures/component') {
      return status === 200 ? Response.json({ component: { measures: [{ metric: 'bugs', value: '0' }] } }) : new Response(null, { status });
    }
    return Response.json({ paging: { total: 0 }, issues: [] });
  } });
  expect(await collectSonarRiskNotes(repo, ['app.js'])).toEqual(['SonarQube baseline skipped: no client or project key configured.']);
  for (const [status, message] of [[404, 'SonarQube baseline analysis is unavailable.'], [503, 'SonarQube baseline measures request failed.']] as const) {
    expect(await collectSonarRiskNotes(repo, ['app.js'], client(status))).toEqual([
      message, 'No matching file findings could be verified; this does not establish zero risk.',
    ]);
  }
  expect(await collectSonarRiskNotes(repo, ['app.js'], client(200))).toEqual(expect.arrayContaining([
    'SonarQube project bugs: 0.', 'SonarQube returned no open findings for the selected files.',
  ]));
});

it('refuses missing publishing settings before discovery, without imposing them on dry runs', () => fixture(async cwd => {
  const discover = vi.fn(async () => []);
  for (const key of ['GITHUB_TOKEN', 'SONAR_TOKEN', 'SONAR_ORG']) vi.stubEnv(key, '');
  try {
    await expect(runCli(['run'], cwd, discover)).rejects.toThrow('Missing publishing settings: GITHUB_TOKEN, SONAR_TOKEN, SONAR_ORG');
    await expect(runCli(['run', '--public-release-research'], cwd, discover)).rejects.toThrow('requires --local-only');
    await expect(runCli(['run', '--dry-run', '--local-only', '--public-release-research'], cwd, discover)).rejects.toThrow('cannot be used with --dry-run');
    expect(discover).not.toHaveBeenCalled();
    await expect(runCli(['run', '--dry-run'], cwd, discover)).resolves.toContain('Status: COMPLETED');
    expect(discover).toHaveBeenCalledOnce();
  } finally { vi.unstubAllEnvs(); }
}), 60_000);
