import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY } from '@future-agi/omega-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collectSonarRiskNotes, fetchReleaseContext, scanPackageCallSites } from '../src/agents/analyst-context.js';
import type { AnalystSonarClient } from '../src/agents/analyst-context.js';
import { generateBehavioralProbe, runMigrationAnalysis } from '../src/agents/migration-analyst.js';
import type { BehavioralProbeOptions, MigrationAnalysisOptions } from '../src/agents/migration-analyst.js';
import type { MigrationPlan, TargetRepoConfig, UpgradeCandidate } from '../src/contracts/schemas.js';
import { runCommand } from '../src/engine/process-runner.js';
import { runStageC } from '../src/engine/stage-runner.js';
import { createOmegaRuntime } from '../src/integrations/omega-runtime.js';
import type { OmegaPromptRunner } from '../src/integrations/omega-runtime.js';
import { runMigrationAnalystWorkflow } from '../src/workflows/migration-analyst.js';

let root: string;
const secret = 'synthetic-stage3-credential';
const githubSecret = 'synthetic-github-transport-only';
const candidate: UpgradeCandidate = { idempotencyKey: 'nightshift/dep-fixture-widget-2.0.0', repoId: 'fixture',
  packageName: '@org/widget', currentVersion: '1.0.0', targetVersion: '2.0.0', semverDiff: 'major', advisoryCount: 0, priorityScore: 3 };
const plan: MigrationPlan = { idempotencyKey: candidate.idempotencyKey, breakingChanges: ['Total must remain 42'], affectedFiles: ['source.mjs'],
  sonarRiskNotes: [], shouldDefer: false, deferReason: null };
const manifest = JSON.stringify({ name: '@org/widget', exports: './widget.mjs', scripts: { test: 'node --test suite.test.mjs' } });
const source = `import { sum as calculate } from '@org/widget'; // ${secret}\nexport const total = (left, right) => calculate(left, right);\n`;
const passCode = `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { total } from '../../source.mjs';
test('preserves total', () => { assert.equal(total(40, 2), 42); assert.equal(process.env.SONAR_TOKEN, undefined); });\n`;
const probeReply = (code = passCode, fileExtension = '.test.mjs') => ({ content: JSON.stringify({ code, fileExtension, testCaseNames: ['preserves total'] }) });
const offline = vi.fn<typeof fetch>().mockRejectedValue(new Error(secret));

async function put(path: string, content: string, base = root): Promise<void> {
  const output = join(base, path);
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, content);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runCommand('git', args, { cwd });
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

async function runtime() {
  return createOmegaRuntime({ omegaStateDir: join(root, 'state'), nightshiftLlmBaseUrl: 'https://example.invalid/v1',
    nightshiftLlmApiKey: secret, nightshiftLlmModel: 'fixture' });
}

async function fixture(suitePasses = true): Promise<BehavioralProbeOptions & MigrationAnalysisOptions> {
  const checkout = join(root, 'checkout');
  const worktreePath = join(root, 'linked worktree');
  await put('source.mjs', source, checkout);
  await put('package.json', manifest, checkout);
  await put('widget.mjs', 'export const sum = (left, right) => left + right;', checkout);
  await put('suite.test.mjs', `import { test } from 'node:test';
import assert from 'node:assert/strict';
test('existing suite', () => assert.equal(${suitePasses}, true));\n`, checkout);
  await git(checkout, 'init', '-q', '-b', 'main');
  await git(checkout, 'add', '.');
  await git(checkout, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture baseline');
  const baselineCommit = await git(checkout, 'rev-parse', 'HEAD');
  await git(checkout, 'worktree', 'add', '-q', '--detach', worktreePath, baselineCommit);
  const repo: TargetRepoConfig = { id: 'fixture', name: 'Fixture', repoUrl: 'https://example.invalid/repo', localPath: checkout,
    baseBranch: 'main', testCommand: `"${process.execPath}" --test suite.test.mjs`, sonarProjectKey: 'fixture', maxOpenPrs: 1 };
  return { candidate, plan, repo, runtime: await runtime(), worktreePath, baselineCommit, releaseOptions: { fetchImpl: offline } };
}

function analysisOptions(runtimeValue: Awaited<ReturnType<typeof runtime>>, runner: OmegaPromptRunner): MigrationAnalysisOptions {
  const repo: TargetRepoConfig = { id: 'fixture', name: 'Fixture', repoUrl: 'https://example.invalid/repo', localPath: root,
    baseBranch: 'main', testCommand: 'node --test', sonarProjectKey: 'fixture', maxOpenPrs: 1 };
  return { repo, candidate, runtime: runtimeValue, runner, worktreePath: root, releaseOptions: { fetchImpl: offline } };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'migration analyst '));
  vi.stubEnv('SONAR_TOKEN', secret);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  // Windows will not unlink an archived read-only file until its mode is reset.
  const archive = join(root, 'state', 'checkpoints', 'locked-probes');
  for (const name of await readdir(archive).catch(() => [])) await chmod(join(archive, name), 0o600);
  await rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
});

describe('deterministic analyst evidence', () => {
  it('finds multiline static, side-effect, dynamic and CJS imports without matching lookalikes or following junctions', async () => {
    await put('package.json', JSON.stringify({ scripts: { test: 'vitest run' }, devDependencies: { mocha: '1' } }));
    await put('a/source.ts', ["// require('@org/widget')", "import { total }", "  from '@org/widget';", "import '@org/widget/setup';",
      "const api = require(", " '@org/widget/api'", ');', "void import('@org/widget/dynamic', { with: {} });", "import('@org/widget' + '/computed');",
      "const unrelated = '@org/widget';", "object.require('@org/widget');", "require('@org/widget-extra');", "/* import '@org/widget'; */",
      'const regex = /require("@org\\/widget")/;', "const template = `require('@org/widget')`;",
      "const nested = `outer ${`inner require('@org/widget')`}`;", "const actual = `total: ${require('@org/widget').total}`;"].join('\n'));
    await put('tests/b.spec.ts', "import '@org/widget/tests';");
    for (const name of ['node_modules', '.git', 'dist', 'build', 'coverage', '.worktrees', '.nightshift', '.omega', 'runs']) {
      await put(`${name}/excluded.ts`, "import '@org/widget';");
    }
    await symlink(join(root, 'build'), join(root, 'z-linked'), 'junction');
    const evidence = await scanPackageCallSites(root, '@org/widget');
    expect(evidence).toMatchObject({ affectedFiles: ['a/source.ts', 'tests/b.spec.ts'], testFiles: ['tests/b.spec.ts'], testRunner: 'vitest' });
    expect(evidence.referenceCount).toBe(6);
    expect(evidence.callSites.filter(site => site.path === 'a/source.ts').map(({ line }) => line)).toEqual([2, 4, 5, 8, 17]);
  });

  it('prefers late behavior and scoped aliases, links route options and relevant assertions, and skips secret and generated files', async () => {
    await put('a/app.ts', ["import { shim as middleware } from '@org/widget';", 'const opts = { strict: true, token: "not-for-the-model" };',
      ...Array.from({ length: 90 }, () => '// far from the import'),
      "export function routes(app) { app.use(middleware(opts)); return app.get('/health', (_req, res) => res.status(204).end()); }",
      'function shadow(middleware) { return middleware({ doNotCollect: true }); }'].join('\n'));
    await put('b.cjs', "const { Client: LocalClient } = require('@org/widget');\nconst client = new LocalClient({ mode: 'strict' });\nmodule.exports.run = input => client.prepare(input).send();\nfunction ignored(require) { return require('@org/widget'); }");
    await put('tests/app.spec.ts', "import { routes } from '../a/app.js';\ntest('health', async () => { const response = await run(routes); expect(response.status).toBe(204); });");
    await put('tests/noise.spec.ts', "test('noise', () => expect('unrelated assertion').toBe('unrelated assertion'));");
    await put('.env.ts', "import '@org/widget'; const hidden = 'environment file credential';");
    await put('generated/bundle.ts', "import '@org/widget'; const hidden = 'generated source';");
    await put('package-lock.json', 'raw lockfile contents');
    const result = await scanPackageCallSites(root, '@org/widget');
    expect(result).toMatchObject({ affectedFiles: ['a/app.ts', 'b.cjs'], referenceCount: 2, usageCount: 3, applicationFileCount: 2, relevantTestFileCount: 1 });
    expect(result.callSites[0]).toMatchObject({ kind: 'usage', line: 93, snippet: expect.stringContaining("status(204)") });
    const excerpts = JSON.stringify(result.callSites);
    expect(excerpts).toContain('client.prepare(input).send()');
    expect(excerpts).toContain('new LocalClient');
    expect(excerpts).toContain('strict: true');
    expect(excerpts).toContain('response.status).toBe(204)');
    expect(excerpts).not.toMatch(/doNotCollect|not-for-the-model|unrelated assertion|environment file credential|generated source|raw lockfile/);
  });

  it('collects relevant tooling scripts and config without executing npm or reading other scripts', async () => {
    await put('package.json', JSON.stringify({ scripts: { test: 'mocha --recursive', unrelated: 'some-tool unrelated marker' }, devDependencies: { mocha: '9' } }));
    await put('.mocharc.json', '{"spec":"test/**/*.spec.js","timeout":250}');
    await put('.npmrc', 'secret npm configuration');
    const result = await scanPackageCallSites(root, 'mocha', { testCommand: 'npm test' });
    expect(result.testRunner).toBe('mocha');
    expect(result.callSites).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'package.json', kind: 'tooling', snippet: expect.stringContaining('mocha --recursive') }),
      expect.objectContaining({ path: '.mocharc.json', kind: 'tooling', snippet: expect.stringContaining('test/**/*.spec.js') }),
    ]));
    expect(JSON.stringify(result)).not.toMatch(/unrelated marker|secret npm configuration/);
  });

  it('orders and caps excerpts deterministically, redacts source secrets, and does not choose between conflicting test scripts', async () => {
    await put('package.json', JSON.stringify({ scripts: { test: 'jest && node --test' } }));
    await put('z.mjs', "require('widget');");
    await put('a.mjs', `require('widget'); // ${secret}\nrequire('widget/subpath');`);
    const limits = { maxFiles: 1, maxSnippetsPerFile: 1, maxSnippetChars: 64, maxTotalChars: 60 };
    const evidence = await scanPackageCallSites(root, 'widget', limits);
    expect(evidence).toEqual(await scanPackageCallSites(root, 'widget', limits));
    expect(evidence).toMatchObject({ affectedFiles: ['a.mjs'], callSites: [{ path: 'a.mjs', line: 1 }], truncated: true, testRunner: 'unknown' });
    expect(evidence.callSites[0]?.snippet).toContain('[REDACTED]');
    expect(JSON.stringify(evidence)).not.toContain(secret);
  });

  it('selects versions in (current, target], bounds notes, and routes credentials to the GitHub API only', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ name: '@org/widget', versions: {
      '2.0.0': { version: '2.0.0', repository: { url: 'git+https://github.com/org/widget.git' } },
    } })).mockResolvedValueOnce(Response.json([
      { tag_name: 'v3.0.0', body: 'future' }, { tag_name: 'v1.0.0', body: 'old' }, { tag_name: 'garbage', body: 'invalid' },
      { tag_name: 'v2.0.0', body: `target ${githubSecret}` }, { tag_name: 'v1.1.0', body: 'middle' }, { tag_name: 'v1.2.0', body: 'draft', draft: true },
    ]));
    const notes = await fetchReleaseContext('@org/widget', '1.0.0', '2.0.0', { fetchImpl: request, githubToken: githubSecret, maxChars: 36 });
    expect(notes.notes.join('')).toHaveLength(36);
    expect(notes.notes.join('')).toContain('target [REDACTED]');
    expect(notes.notes.join('')).not.toMatch(/future|old|invalid|draft/);
    expect(String(request.mock.calls[0]?.[0])).toBe('https://registry.npmjs.org/%40org%2Fwidget');
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).has('authorization')).toBe(false);
    expect(new Headers(request.mock.calls[1]?.[1]?.headers).get('authorization')).toBe(`Bearer ${githubSecret}`);
    for (const [, init] of request.mock.calls) expect(init).toMatchObject({ redirect: 'error', signal: expect.any(AbortSignal) });
  });

  it('uses a version-pinned changelog, rejects unsafe coordinates, and returns fixed offline/timeout warnings', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ versions: { '2.0.0': {} }, repository: 'https://github.com/org/lib' }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(new Response(`# Changelog\n## [2.0.0]\nNew ${secret}\n## [1.0.0]\nOld\n`));
    const context = await fetchReleaseContext('widget', '1.0.0', '2.0.0', { fetchImpl });
    expect(context.notes).toEqual(['## [2.0.0]\nNew [REDACTED]']);
    expect(String(fetchImpl.mock.calls[2]?.[0])).toContain('/contents/CHANGELOG.md?ref=v2.0.0');
    const unsafe = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ versions: { '2.0.0': {} }, repository: 'https://wrong:secret@github.com/org/lib' }));
    expect((await fetchReleaseContext('widget', '1.0.0', '2.0.0', { fetchImpl: unsafe })).notes).toEqual([]);
    expect(unsafe).toHaveBeenCalledOnce();
    const timeout: typeof fetch = async () => { throw new DOMException(secret, 'TimeoutError'); };
    for (const fetcher of [timeout, offline]) expect(JSON.stringify(await fetchReleaseContext('widget', '1.0.0', '2.0.0', { fetchImpl: fetcher }))).not.toContain(secret);
  });

  it('orders selected SonarQube paths and findings alphabetically across case and accents', async () => {
    const { repo } = analysisOptions(await runtime(), vi.fn<OmegaPromptRunner>());
    const input = ['Zoo.ts', 'éclair.ts', 'apple.ts'];
    const getProjectIssues = vi.fn<AnalystSonarClient['getProjectIssues']>().mockResolvedValue(input.map((path) => ({
      key: path, component: `fixture:${path}`, severity: 'MAJOR', line: 1, rule: 'js:S1', message: 'fixture',
    })));
    const getProjectMeasures = vi.fn<AnalystSonarClient['getProjectMeasures']>().mockResolvedValue([]);
    const expected = ['apple.ts', 'éclair.ts', 'Zoo.ts'];
    const notes = await collectSonarRiskNotes(repo, input, { getProjectIssues, getProjectMeasures });
    expect(getProjectIssues).toHaveBeenCalledExactlyOnceWith('fixture', { branch: 'main', filePaths: expected, maxItems: 25 });
    expect(notes.slice(1)).toEqual(expected.map((path) => `SonarQube file finding ${path}:1 MAJOR js:S1: fixture`));
  });

  it('separates SonarQube file findings from branch metrics and distinguishes missing measures from zero', async () => {
    const { repo } = analysisOptions(await runtime(), vi.fn<OmegaPromptRunner>());
    const getProjectIssues = vi.fn<AnalystSonarClient['getProjectIssues']>().mockResolvedValue([
      { key: '1', component: 'fixture:source.mjs', severity: 'MAJOR', line: 3, rule: 'js:S1', message: secret },
      { key: '2', component: 'fixture:other.mjs', severity: 'MAJOR', line: 2, rule: 'js:S2', message: 'off-scope' },
    ]);
    const getProjectMeasures = vi.fn<AnalystSonarClient['getProjectMeasures']>().mockResolvedValue([]);
    const sonar = { getProjectIssues, getProjectMeasures };
    expect(await collectSonarRiskNotes(repo, [], sonar)).toEqual(['SonarQube baseline measures are unavailable.']);
    expect(getProjectIssues).not.toHaveBeenCalled();
    getProjectMeasures.mockResolvedValue([{ metric: 'bugs', value: '0', periodValue: undefined }]);
    const notes = await collectSonarRiskNotes(repo, ['source.mjs'], sonar);
    expect(notes).toContain('SonarQube project bugs: 0.');
    expect(notes).toContain('SonarQube project security_hotspots: unavailable.');
    expect(notes).toContain('SonarQube file finding source.mjs:3 MAJOR js:S1: [REDACTED]');
    expect(notes.join()).not.toMatch(/off-scope|synthetic/);
    expect(getProjectIssues).toHaveBeenCalledExactlyOnceWith('fixture', { branch: 'main', filePaths: ['source.mjs'], maxItems: 25 });
    expect(getProjectMeasures).toHaveBeenLastCalledWith('fixture', { branch: 'main', metrics: ['bugs', 'vulnerabilities', 'security_hotspots', 'complexity'] });
  });
});

describe('MigrationAnalyst 1A', () => {
  it('keeps a grounded security deferral even when useful public release evidence is available', async () => {
    await put('source.mjs', source);
    const deferred = { ...plan, shouldDefer: true, deferReason: 'Security review is required before testing or publishing.' };
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: JSON.stringify(deferred) });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ name: '@org/widget', version: '2.0.0', repository: 'https://github.com/org/lib' }))
      .mockResolvedValueOnce(Response.json([{ tag_name: 'v2.0.0', body: 'Fixture release: rejects an empty name.' }]));
    const options = analysisOptions(await runtime(), runner);
    await expect(runMigrationAnalysis({ ...options, releaseOptions: { access: 'public', fetchImpl } })).resolves.toEqual(deferred);
    expect(runner.mock.calls[0]?.[1]).toContain('Fixture release: rejects an empty name.');
    expect(runner.mock.calls[0]?.[0]).toMatchObject({ instructions: expect.stringContaining('proves neither safety nor incompatibility') });
    expect(runner.mock.calls[0]?.[0]).toMatchObject({ instructions: expect.stringContaining('not approval to merge or publish') });
  });

  it('corrects a schema failure once using fixed feedback and validates the grounded plan', async () => {
    await put('source.mjs', source);
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValueOnce({ content: JSON.stringify({ ...plan, [secret]: 'invalid field' }) })
      .mockResolvedValueOnce({ content: JSON.stringify({ ...plan, sonarRiskNotes: [`Concern: ${secret}`] }) });
    const options = analysisOptions(await runtime(), runner);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ versions: { '2.0.0': {} }, repository: 'https://github.com/org/lib' }))
      .mockResolvedValueOnce(Response.json([{ tag_name: 'v2.0.0', body: `release-marker ${githubSecret}` }]));
    const onEvidence = vi.fn<NonNullable<MigrationAnalysisOptions['onEvidence']>>();
    const artifact = await runMigrationAnalysis({ ...options, releaseOptions: { fetchImpl, githubToken: githubSecret }, onEvidence });
    expect(onEvidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ phase: 'impact', corrected: true, outcome: 'proceed',
      usage: expect.objectContaining({ referenceCount: 1, usageCount: 1 }),
      release: expect.objectContaining({ targetCovered: true, status: 'retrieved' }) }));
    expect(JSON.stringify(onEvidence.mock.calls)).not.toMatch(/release-marker|calculate\(left|synthetic-/);
    expect(artifact).toEqual({ ...plan, sonarRiskNotes: ['Concern: [REDACTED]'] });
    const [first, correction] = runner.mock.calls;
    expect(first?.[0]).toMatchObject({ name: 'MigrationAnalyst', memory: false });
    expect(first?.[2]).toMatchObject({ maxTurns: 1, maxModelCalls: 1 });
    expect(first?.[1]).toContain('release-marker [REDACTED]');
    expect(first?.[1]).not.toMatch(/synthetic-stage3|synthetic-github/);
    expect(correction?.[1]).toContain('Remove fields outside');
    const { validation, ...repeated } = JSON.parse(correction?.[1] ?? '{}');
    expect(validation).toContain('Remove fields outside');
    expect(repeated).toEqual(JSON.parse(first?.[1] ?? '{}'));
    expect(correction?.[1]).not.toMatch(/synthetic-stage3|invalid field|synthetic-github/);
    expect(first?.[0]).not.toBe(correction?.[0]);
  });

  it('accepts a plan wrapped in one JSON code fence and gives the model a 240 second deadline', async () => {
    await put('source.mjs', source);
    const fenced = `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\``;
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: fenced });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    try {
      await expect(runMigrationAnalysis(analysisOptions(await runtime(), runner))).resolves.toEqual(plan);
      expect(timeout).toHaveBeenCalledWith(240_000);
    } finally { timeout.mockRestore(); }
    expect(runner).toHaveBeenCalledOnce();
  });

  it('supplies the Node version and engines.node and says baseline Sonar findings alone do not defer', async () => {
    await put('source.mjs', source);
    await put('package.json', JSON.stringify({ name: 'app', engines: { node: '>=18.0.0 <23' } }));
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: JSON.stringify(plan) });
    await runMigrationAnalysis(analysisOptions(await runtime(), runner));
    const payload: unknown = JSON.parse(runner.mock.calls[0]?.[1] ?? 'null');
    expect(payload).toMatchObject({ runtime: { nodeVersion: process.version, packageNodeEngine: '>=18.0.0 <23' } });
    const agent = runner.mock.calls[0]![0];
    for (const text of ['runtime.nodeVersion', 'already exist on the baseline branch', 'alone are not a reason to defer', 'security-sensitive risk']) {
      expect(agent).toMatchObject({ instructions: expect.stringContaining(text) });
    }
    await rm(join(root, 'package.json'));
    runner.mockClear();
    await runMigrationAnalysis(analysisOptions(await runtime(), runner));
    expect(JSON.parse(runner.mock.calls[0]?.[1] ?? 'null')).toMatchObject({ runtime: { nodeVersion: process.version, packageNodeEngine: null } });
  });

  it('redacts a config-only credential even when it crosses the source snippet limit', async () => {
    const onlyInConfig = 'option-boundary-'.repeat(45);
    await put('source.mjs', `import '@org/widget'; // ${onlyInConfig}`);
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: JSON.stringify(plan) });
    await runMigrationAnalysis({ ...analysisOptions(await runtime(), runner), credentialValues: [onlyInConfig], scanOptions: { maxSnippetChars: 40 } });
    expect(runner.mock.calls[0]?.[1]).toContain('[REDACTED]');
    expect(runner.mock.calls[0]?.[1]).not.toContain('option-boundary');

    const crossing = "credential-prefix ${import('@org/widget/private-fragment')";
    await put('source.mjs', 'const title = `' + crossing + '}`;');
    const evidence = await scanPackageCallSites(root, '@org/widget', {
      redact: (text) => text.replaceAll(crossing, '[REDACTED]'),
    });
    expect(evidence.affectedFiles).toEqual(['source.mjs']);
    expect(JSON.stringify(evidence)).not.toContain('private-fragment');
  });

  it.each([
    '```json\n{}\n```', '{"idempotencyKey":"wrong"}', JSON.stringify({ ...plan, affectedFiles: ['../elsewhere'] }),
    JSON.stringify({ ...plan, shouldDefer: true }), JSON.stringify({ ...plan, idempotencyKey: 'wrong' }),
  ])('stops after one fresh correction for an invalid plan (%s)', async (invalid) => {
    await put('source.mjs', source);
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: invalid });
    await expect(runMigrationAnalysis(analysisOptions(await runtime(), runner))).rejects.toMatchObject({ name: 'MigrationAnalystError', code: 'PLAN_INVALID' });
    expect(runner).toHaveBeenCalledTimes(2);
  });
});

describe('MigrationAnalyst 1B with native Stage A', () => {
  it('locks the exact passing bytes and leaves tracked source and package.json unchanged', async () => {
    const options = await fixture();
    const sourceBefore = await readFile(join(options.worktreePath, 'source.mjs'));
    const manifestBefore = await readFile(join(options.worktreePath, 'package.json'));
    const timingSecret = 'timing-secret-20ms-hidden';
    const printingCode = passCode.replace('assert.equal(total(40, 2), 42);', `assert.equal(total(40, 2), 42); console.log(${JSON.stringify(timingSecret.slice(0, 14))} + ${JSON.stringify(timingSecret.slice(14))});`);
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue(probeReply(printingCode));
    const pass = await generateBehavioralProbe({ ...options, runner, credentialValues: [timingSecret] });
    expect(pass.status).toBe('passed');
    if (pass.status !== 'passed') throw new Error('Expected passing fixture');
    expect(pass.stageAResult).toMatchObject({ stage: 'ORIGINAL', classification: 'BASELINE_PASS', existingTestsPassed: true, probeTestsPassed: true });
    expect(pass.probeManifest.probeFilePath).toBe('.nightshift/probes/dep-fixture-widget-2.0.0.probe.test.mjs');
    const bytes = await readFile(join(options.worktreePath, pass.probeManifest.probeFilePath));
    expect(bytes.toString()).toBe(printingCode);
    expect(pass.probeManifest.probeSha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(pass.probeCommandArgs).toEqual([process.execPath, '--test', '--test-reporter=tap', pass.probeManifest.probeFilePath]);
    expect(pass.baseline.normalizedOutput).toContain('preserves total');
    expect(pass.baseline.normalizedOutput).toContain('[REDACTED]');
    expect(pass.baseline.normalizedOutput).not.toContain('timing-secret');
    await expect(runStageC(options.worktreePath, options.repo, pass.baseline)).resolves.toMatchObject({ classification: 'CLEAN_UPGRADE' });
    expect(await readFile(join(options.worktreePath, 'source.mjs'))).toEqual(sourceBefore);
    expect(await readFile(join(options.worktreePath, 'package.json'))).toEqual(manifestBefore);
    const payload: unknown = JSON.parse(runner.mock.calls[0]?.[1] ?? 'null');
    expect(payload).toMatchObject({ plan, candidate, applicationFiles: ['source.mjs'], probeDirectory: '.nightshift/probes/',
      evidence: { callSites: expect.arrayContaining([expect.objectContaining({ kind: 'usage', snippet: expect.stringContaining('calculate(left, right)') })]) },
      runner: { name: 'node-test', conventions: expect.any(String) } });
    expect(runner.mock.calls[0]?.[1]).not.toContain(secret);
  }, 20_000);

  it('repairs once with redacted normalized diagnostics and does not claim success after a failed retry', async () => {
    const bad = passCode.replace('assert.equal(total(40, 2), 42)', `assert.equal(total(40, 2), 0, ${JSON.stringify(secret.slice(0, 14))} + ${JSON.stringify(secret.slice(14))})`);
    const options = await fixture();
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValueOnce(probeReply(bad)).mockResolvedValueOnce(probeReply());
    const result = await generateBehavioralProbe({ ...options, runner });
    expect(result.status).toBe('passed');
    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[1]?.[1]).toContain('[REDACTED]');
    expect(runner.mock.calls[1]?.[1]).not.toContain(secret);
    if (result.status !== 'passed') throw new Error('Expected passing repaired fixture');
    expect(result.probeManifest.probeSha256).toBe(createHash('sha256').update(passCode).digest('hex'));

    const secondCandidate = { ...candidate, idempotencyKey: 'other-probe-key' };
    runner.mockReset().mockResolvedValue(probeReply(bad));
    await expect(generateBehavioralProbe({ ...options, candidate: secondCandidate, plan: { ...plan, idempotencyKey: secondCandidate.idempotencyKey }, runner }))
      .rejects.toMatchObject({ code: 'PROBE_FAILED' });
    expect(runner).toHaveBeenCalledTimes(2);
  }, 25_000);

  it('does not repair a failing existing suite, a setup failure or tracked changes', async () => {
    const options = await fixture(false);
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue(probeReply());
    await expect(generateBehavioralProbe({ ...options, runner })).rejects.toMatchObject({ code: 'BASELINE_FAILED' });
    expect(runner).toHaveBeenCalledOnce();
    const other = { ...candidate, idempotencyKey: 'setup-probe-key' };
    const configured = { ...options, candidate: other, plan: { ...plan, idempotencyKey: other.idempotencyKey }, runner };
    await expect(generateBehavioralProbe({ ...configured, repo: { ...options.repo, testCommand: 'nonexistent-nightshift-fixture-executable' } }))
      .resolves.toMatchObject({ status: 'skipped', reason: 'unsupported-runner' });
    expect(runner).toHaveBeenCalledOnce();
    const missingNode = join(options.worktreePath, 'nonexistent', process.platform === 'win32' ? 'node.exe' : 'node');
    await expect(generateBehavioralProbe({ ...configured, repo: { ...options.repo, testCommand: `"${missingNode}" --test` } }))
      .rejects.toMatchObject({ code: 'PROBE_SETUP' });
    await put('source.mjs', 'unexpected tracked change', options.worktreePath);
    await expect(generateBehavioralProbe(configured)).rejects.toMatchObject({ code: 'BASELINE_CHANGED' });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(await readFile(join(options.worktreePath, 'source.mjs'), 'utf8')).toBe('unexpected tracked change');
  }, 20_000);

  it('lets the model skip an ungrounded hypothesis without writing or running a probe', async () => {
    const options = await fixture();
    const onEvidence = vi.fn<NonNullable<BehavioralProbeOptions['onEvidence']>>();
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: '{"skipReason":"no-grounded-behavior"}' });
    const stageAExecutor = vi.fn<NonNullable<BehavioralProbeOptions['stageAExecutor']>>();
    await expect(generateBehavioralProbe({ ...options, runner, stageAExecutor, onEvidence })).resolves.toEqual({
      status: 'skipped', reason: 'no-testable-breaking-changes',
    });
    expect(runner).toHaveBeenCalledOnce();
    expect(stageAExecutor).not.toHaveBeenCalled();
    expect(await readdir(join(options.worktreePath, '.nightshift')).catch(() => [])).toEqual([]);
    expect(onEvidence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ phase: 'probe', outcome: 'skipped', reason: 'no-grounded-behavior' }));
  });

  it('skips early and rejects unsafe extensions, traversal, unrelated files and redirected directories', async () => {
    const options = await fixture();
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue(probeReply(passCode, '/../source.mjs'));
    const stageAExecutor = vi.fn<NonNullable<BehavioralProbeOptions['stageAExecutor']>>();
    const input = { ...options, runner, stageAExecutor };
    await expect(generateBehavioralProbe({ ...input, plan: { ...plan, shouldDefer: true, deferReason: 'wait' } })).resolves.toEqual({ status: 'skipped', reason: 'deferred' });
    await expect(generateBehavioralProbe({ ...input, plan: { ...plan, breakingChanges: [] } })).resolves.toEqual({ status: 'skipped', reason: 'no-testable-breaking-changes' });
    const evidence = await scanPackageCallSites(options.worktreePath, candidate.packageName);
    await expect(generateBehavioralProbe({ ...input, evidence: { ...evidence, testRunner: 'unknown' } })).resolves.toEqual({ status: 'skipped', reason: 'unsupported-runner' });
    const unsafe = { ...candidate, idempotencyKey: '../source' };
    await expect(generateBehavioralProbe({ ...input, candidate: unsafe, plan: { ...plan, idempotencyKey: unsafe.idempotencyKey } })).rejects.toMatchObject({ code: 'PROBE_PATH' });
    expect(runner).not.toHaveBeenCalled();
    await expect(generateBehavioralProbe(input)).rejects.toMatchObject({ code: 'PROBE_INVALID' });
    const path = '.nightshift/probes/dep-fixture-widget-2.0.0.probe.test.mjs';
    await put(path, 'unrelated', options.worktreePath);
    await expect(generateBehavioralProbe(input)).rejects.toMatchObject({ code: 'PROBE_PATH' });
    expect(await readFile(join(options.worktreePath, path), 'utf8')).toBe('unrelated');
    await rm(join(options.worktreePath, '.nightshift/probes'), { recursive: true });
    const redirected = join(root, 'redirected');
    await mkdir(redirected);
    await symlink(redirected, join(options.worktreePath, '.nightshift/probes'), 'junction');
    await expect(generateBehavioralProbe(input)).rejects.toMatchObject({ code: 'PROBE_PATH' });
    expect(await readdir(redirected)).toEqual([]);
    expect(stageAExecutor).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledOnce();
  }, 20_000);
});

describe('durable analyst workflow', () => {
  it('reuses a recorded reservation after an interrupted verification without another model call', async () => {
    const options = await fixture();
    let saved: unknown;
    const probeProgress: NonNullable<BehavioralProbeOptions['probeProgress']> = {
      load: async () => saved,
      save: async (receipt) => { saved = receipt; },
    };
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue(probeReply());
    await expect(generateBehavioralProbe({ ...options, runner, probeProgress,
      stageAExecutor: async () => { throw new Error('interrupted while running Stage A'); } })).rejects.toMatchObject({ code: 'PROBE_SETUP' });
    expect(saved).toMatchObject({ attempt: 1 });
    await expect(generateBehavioralProbe({ ...options, runner, probeProgress })).resolves.toMatchObject({ status: 'passed' });
    expect(runner).toHaveBeenCalledOnce();
  }, 25_000);

  it.each([
    `console.error('ok 1 - preserves total');`,
    passCode.replace("test('preserves total'", "test.skip('preserves total'"),
    passCode.replace('total(40, 2), 42', "typeof total, 'function'"),
    passCode.replace('total(40, 2), 42', '42, 42'),
    passCode.replace('total(40, 2), 42', '(total(40, 2), 42), 42'),
    passCode.replace('total(40, 2), 42', 'total(40, 2), total(40, 2)'),
  ])('rejects superficial probes before writing or executing them', async (code) => {
      const options = await fixture();
      const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue(probeReply(code));
      const stageAExecutor = vi.fn<NonNullable<BehavioralProbeOptions['stageAExecutor']>>();
      const onEvidence = vi.fn<NonNullable<BehavioralProbeOptions['onEvidence']>>();
      await expect(generateBehavioralProbe({ ...options, runner, stageAExecutor, onEvidence })).rejects.toMatchObject({ code: 'PROBE_INVALID' });
      expect(runner).toHaveBeenCalledOnce();
      expect(stageAExecutor).not.toHaveBeenCalled();
      expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ phase: 'probe', outcome: 'failed', reason: 'PROBE_INVALID' }));
    }, 25_000,
  );

  it('checkpoints each step, archives exact passing bytes out of tree, and verifies the digest when reusing a completed run', async () => {
    const options = await fixture();
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValueOnce({ content: JSON.stringify(plan) }).mockResolvedValueOnce(probeReply());
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ versions: { '2.0.0': {} }, repository: 'https://github.com/org/lib' }))
      .mockResolvedValueOnce(Response.json([{ tag_name: '2.0.0', body: 'private raw release evidence' }]));
    const input = { ...options, runner, releaseOptions: { fetchImpl } };
    await put('scratch.mjs', "import '@org/widget/scratch';", options.worktreePath);
    const first = await runMigrationAnalystWorkflow(input);
    expect(first.plan).toEqual(plan);
    expect(first.probe.status).toBe('passed');
    if (first.probe.status !== 'passed') throw new Error('Expected workflow success');
    expect(runner.mock.calls[0]?.[1]).toContain('private raw release evidence');
    expect(runner.mock.calls[0]?.[1]).not.toContain('scratch.mjs');
    expect(runner.mock.calls[1]?.[1]).not.toContain('scratch.mjs');
    expect(runner.mock.calls[1]?.[1]).not.toContain('private raw release evidence');
    const checkpointDir = join(root, 'state', 'checkpoints');
    const saved = await readFile(join(checkpointDir, 'runs.json'), 'utf8');
    expect(saved).not.toMatch(/synthetic-stage3|private raw release evidence/);
    const store = options.runtime.checkpointer.store;
    const [record] = await store.list('succeeded');
    if (!record) throw new Error('Expected a persisted run');
    const checkpoints = record.run.checkpoints;
    const impactIndex = checkpoints.findIndex((point) => point.completedNodeIds.includes('impact-analysis') && !point.completedNodeIds.includes('behavioral-probe'));
    expect(impactIndex).toBeGreaterThanOrEqual(0);
    expect(checkpoints.some((point) => point.completedNodeIds.includes('behavioral-probe'))).toBe(true);
    expect(JSON.stringify(record)).not.toMatch(/synthetic-stage3|private raw release evidence/);
    expect(record.run.steps.find(step => step.nodeId === 'impact-analysis')?.output).toMatchObject({ content: {
      evidence: { phase: 'impact', outcome: 'proceed', release: { status: 'retrieved', targetCovered: true } },
    } });
    expect(record.run.steps.find(step => step.nodeId === 'behavioral-probe')?.output).toMatchObject({ content: {
      evidence: { phase: 'probe', outcome: 'passed', reason: 'grounded-probe-locked' },
    } });
    const archived = join(checkpointDir, 'locked-probes', first.probe.probeManifest.probeSha256);
    expect(await readFile(archived, 'utf8')).toBe(passCode);
    const resumed = await runMigrationAnalystWorkflow({ ...input, runtime: await runtime() });
    expect(resumed).toMatchObject({ plan, probe: { status: 'passed', probeManifest: first.probe.probeManifest, stageAResult: first.probe.stageAResult } });
    expect(runner).toHaveBeenCalledTimes(2);

    // Simulate process loss after the probe file was reserved but before 1B was committed.
    const impactCheckpoint = checkpoints[impactIndex];
    if (!impactCheckpoint) throw new Error('Expected the 1A checkpoint');
    await store.save({ workflow: record.workflow, input: record.input, createdAt: record.createdAt,
      metadata: { ...record.metadata, [WORKFLOW_CHECKPOINT_RUNNING_METADATA_KEY]: 'synthetic-stopped-run' },
      run: { ...record.run, status: 'failed', output: null, checkpoints: checkpoints.slice(0, impactIndex + 1),
        steps: record.run.steps.filter((step) => step.superstep <= impactCheckpoint.superstep) } });
    const recovered = await runMigrationAnalystWorkflow({ ...input, runtime: await runtime() });
    expect(recovered.probe).toMatchObject({ status: 'passed', probeManifest: first.probe.probeManifest });
    expect(runner).toHaveBeenCalledTimes(2);

    await chmod(archived, 0o600);
    await writeFile(archived, '// changed');
    await expect(runMigrationAnalystWorkflow(input)).rejects.toMatchObject({ code: 'CHECKPOINT_FAILED' });
    expect(runner).toHaveBeenCalledTimes(2);
  }, 35_000);
});
