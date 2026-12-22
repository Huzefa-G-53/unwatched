import { link, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as generatedOutput from '../src/agents/generated-output.js';
import type { CommandRunner } from '../src/engine/process-runner.js';
import type { OmegaPromptRunner } from '../src/integrations/omega-runtime.js';
import { formatPreflight, runPreflight } from '../src/integrations/preflight.js';

const origin = 'https://github.com/fixture/target.git';
const commit = 'a'.repeat(40);
const env = {
  PATH: 'fixture-path', SONAR_TOKEN: 'sonar-fixture-key', SONAR_ORG: 'fixture-org',
  GITHUB_TOKEN: 'github-fixture-key', NIGHTSHIFT_LLM_BASE_URL: 'https://model.example.invalid',
  NIGHTSHIFT_LLM_API_KEY: 'model-fixture-key', NIGHTSHIFT_LLM_MODEL: 'fixture-model',
  NODE_OPTIONS: 'fixture-node-options', GIT_DIR: 'fixture-git-dir',
};
const fixtureRepo = {
  id: 'fixture', name: 'Fixture', repoUrl: origin, localPath: 'target', baseBranch: 'main',
  testCommand: 'npm test', sonarProjectKey: 'fixture-project', maxOpenPrs: 1,
};
const manifest = JSON.stringify({ scripts: { test: 'node --test' } });
const output = (stdout = '', exitCode = 0, timedOut = false) => ({
  stdout, stderr: `${env.SONAR_TOKEN} ${env.GITHUB_TOKEN}`, exitCode, durationMs: 10, timedOut,
});
const binding = (enabled: boolean) => JSON.stringify({ schema: 1, command: 'mcp.show', data: { name: 'sonarqube', enabled, status: 'ok' } });

interface Overrides {
  head?: string;
  headRef?: string | null;
  entries?: string;
  status?: string;
  filter?: string;
  pushUrl?: string;
  npmSsl?: 'true' | 'false';
  workspaceSelected?: boolean;
  npmTimedOut?: boolean;
  mcpEnabled?: boolean;
  author?: string;
}

function commandFixture(changes: Overrides = {}) {
  return vi.fn<CommandRunner>().mockImplementation(async (name, args, options) => {
    if (name === 'npm' && args[0] === '--version') return output('11.0.0\n', 0, changes.npmTimedOut);
    if (name === 'npm' && args[0] === 'config') {
      if (args[2] === 'strict-ssl') return output(`${changes.npmSsl ?? 'true'}\n`);
      if (args[2] === 'workspace') return changes.workspaceSelected ? output('', 1)
        : output('workspace=\nworkspaces=null\ninclude-workspace-root=false\nglobal=false\n');
    }
    if (name === 'tirion' && args.join(' ') === '--version') return output('tirion 0.5.0.983+a793bae22837\n');
    if (name === 'tirion' && args.join(' ') === 'mcp show --json sonarqube') return output(binding(changes.mcpEnabled ?? true));
    if (name === 'git' && args.join(' ') === '--no-lazy-fetch --version') return output('git version 2.56.0\n');
    expect(args.slice(0, 4)).toEqual(['--no-optional-locks', '--no-lazy-fetch', '-c', 'core.fsmonitor=false']);
    const [command, ...rest] = args.slice(4);
    switch (command) {
      case 'rev-parse': return output(rest.includes('--show-prefix') ? 'true\r\n\r\n' : `${changes.head ?? commit}\n`);
      case 'show-ref': return output(`${commit}\n`);
      case 'symbolic-ref': return changes.headRef === null ? output('', 1) : output(`${changes.headRef ?? 'refs/heads/main'}\n`);
      case 'ls-files': return output(changes.entries ?? `H 100644 ${commit} 0\tpackage.json\0`);
      case 'check-attr': {
        expect(options.stdin).toBe('package.json\0');
        return output(`package.json\0filter\0${changes.filter ?? 'unspecified'}\0`);
      }
      case 'status': return output(changes.status ?? '## main\0');
      case 'var': return output(changes.author ?? 'Fixture <fixture@example.invalid> 1747600000 +0000\n');
      case 'remote': return output(`${rest.includes('--push') ? changes.pushUrl ?? origin : origin}\n`);
      case 'config': return output('', 1);
      default: throw new Error(`Unexpected command ${name} ${args.join(' ')}`);
    }
  });
}

let cwd: string;
let target: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'nightshift-doctor-'));
  target = join(cwd, 'target');
  await mkdir(target);
  await writeFile(join(cwd, 'repos.json'), JSON.stringify([fixtureRepo]));
  await writeFile(join(target, 'package.json'), manifest);
  await writeFile(join(target, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});

function check(result: Awaited<ReturnType<typeof runPreflight>>, label: string) {
  return result.checks.find((row) => row.check === label);
}

const offline = { dryRun: false, live: false };

describe('bounded doctor readiness', () => {
  it('checks local prerequisites offline without mutating the target or creating Omega state', async () => {
    const commandRunner = commandFixture();
    const fetchImpl = vi.fn<typeof fetch>();
    const omegaRunner = vi.fn<OmegaPromptRunner>();
    const result = await runPreflight(cwd, offline, { env, commandRunner, fetchImpl, omegaRunner });
    expect(result.repoCount).toBe(1);
    for (const label of ['Node.js', 'npm', 'Git', 'Tirion', 'Tirion SonarQube MCP', 'Checkout #1', 'Checkout #1 base branch',
      'Checkout #1 cleanliness', 'Checkout #1 lockfile', 'Checkout #1 manifest', 'Checkout #1 test command', 'Checkout #1 test runner',
      'Checkout #1 Git identity', 'Checkout #1 publish origin']) expect(check(result, label)?.status, label).toBe('pass');
    for (const label of ['Tirion headless repair', 'Omega state', 'Omega model', 'Checkout #1 installed readiness',
      'Checkout #1 clean install compatibility', 'SonarQube Cloud', 'GitHub settings']) {
      expect(check(result, label)?.status, label).toBe('unverified');
    }
    expect(check(result, 'Checkout #1 test runner')?.detail).toContain('node-test');
    expect(result.checks.some(({ status }) => status === 'fail')).toBe(false);
    const formatted = formatPreflight(result.checks);
    for (const value of [env.SONAR_TOKEN, env.GITHUB_TOKEN, env.NIGHTSHIFT_LLM_API_KEY, origin, 'fixture@example.invalid', target]) {
      expect(formatted).not.toContain(value);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(omegaRunner).not.toHaveBeenCalled();
    for (const [file, args, options] of commandRunner.mock.calls) {
      expect(options).toMatchObject({ env: { PATH: env.PATH }, timeoutMs: 10_000, maxOutputBytes: expect.any(Number) });
      if (file === 'npm' && args[0] === 'config') {
        expect(options.env).toEqual({ PATH: env.PATH, SONAR_ORG: env.SONAR_ORG });
      } else expect(options.env).toEqual({ PATH: env.PATH });
    }
    expect(await readdir(cwd)).toEqual(['repos.json', 'target']);
    expect(await readdir(target)).toEqual(['package-lock.json', 'package.json']);
    expect(await readFile(join(target, 'package.json'), 'utf8')).toBe(manifest);
  });

  it('does not check the root script in place of a workspace-selected script', async () => {
    await writeFile(join(cwd, 'repos.json'), JSON.stringify([{ ...fixtureRepo, testCommand: 'npm test --workspace=app' }]));
    const result = await runPreflight(cwd, offline, { env, commandRunner: commandFixture() });
    expect(check(result, 'Checkout #1 test command')?.status).toBe('unverified');
    expect(check(result, 'Checkout #1 test runner')?.status).toBe('unverified');
  });

  it('marks inherited workspace selection unverified instead of certifying the root manifest', async () => {
    const configured = { ...env, NPM_CONFIG_WORKSPACE: 'fixture-child' };
    const result = await runPreflight(cwd, offline, { env: configured, commandRunner: commandFixture({ workspaceSelected: true }) });
    expect(check(result, 'Checkout #1 test command')).toMatchObject({ status: 'unverified', detail: expect.stringContaining('workspace selection') });
    expect(check(result, 'Checkout #1 test runner')?.status).toBe('unverified');
    expect(formatPreflight(result.checks)).not.toContain('fixture-child');
  });

  it.each([
    [{ NoDe_TlS_ReJeCt_UnAuThOrIzEd: '0' }, {}, 'NODE_TLS_REJECT_UNAUTHORIZED'],
    [{ NpM_CoNfIg_StRiCt_SsL: 'false' }, {}, 'npm_config_strict_ssl'],
    [{}, { npmSsl: 'false' as const }, 'strict-ssl is disabled'],
  ])('keeps offline doctor usable and blocks remote auth under unsafe TLS (%j)', async (override, command, diagnostic) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const dependencies = { env: { ...env, ...override }, commandRunner: commandFixture(command), fetchImpl };
    const local = await runPreflight(cwd, offline, dependencies);
    const live = await runPreflight(cwd, { live: true, dryRun: false }, dependencies);
    expect(local.checks).toContainEqual(expect.objectContaining({ status: 'warn', detail: expect.stringContaining(diagnostic) }));
    expect(live.checks).toContainEqual(expect.objectContaining({ status: 'fail', detail: expect.stringContaining(diagnostic) }));
    expect(check(local, 'Checkout #1 test runner')?.status).toBe('pass');
    expect(check(live, 'SonarQube Cloud')?.detail).toContain('Live requests blocked');
    expect(fetchImpl).not.toHaveBeenCalled();
    for (const value of [env.SONAR_TOKEN, env.GITHUB_TOKEN, env.NIGHTSHIFT_LLM_API_KEY]) {
      expect(formatPreflight(live.checks)).not.toContain(value);
    }
  });

  it('reports a mismatched base, dirty checkout, missing npm script, invalid effective lockfile and unsafe publish origin', async () => {
    await writeFile(join(target, 'npm-shrinkwrap.json'), '{}');
    await writeFile(join(target, 'package.json'), JSON.stringify({ scripts: { build: 'compile' } }));
    const commandRunner = commandFixture({ head: 'b'.repeat(40), status: '## main\0?? file\0',
      pushUrl: `https://user:${env.GITHUB_TOKEN}@github.com/fixture/target.git`, mcpEnabled: false, author: 'unusable', npmTimedOut: true });
    const result = await runPreflight(cwd, offline, { env, commandRunner });
    for (const label of ['npm', 'Checkout #1 base branch', 'Checkout #1 cleanliness', 'Checkout #1 lockfile', 'Checkout #1 test command']) {
      expect(check(result, label)?.status, label).toBe('fail');
    }
    for (const label of ['Checkout #1 Git identity', 'Checkout #1 publish origin', 'Tirion SonarQube MCP']) {
      expect(check(result, label)?.status, label).toBe('warn');
    }
    expect(check(result, 'Checkout #1 test runner')?.status).toBe('unverified');
    expect(formatPreflight(result.checks)).not.toContain(env.GITHUB_TOKEN);
  });

  it.each([
    [{ filter: 'external' }, 'filter attributes'],
    [{ status: '' }, 'output limit'],
    [{ entries: `H 160000 ${commit} 0\tsubmodule\0` }, 'Submodule'],
    [{ entries: `H 100644 ${commit} 0\tnested/node_modules/vendored.js\0` }, 'tracks files under node_modules'],
  ] as const)('does not claim a clean checkout when evidence is incomplete (%o)', async (override, detail) => {
    const commandRunner = commandFixture(override);
    const result = await runPreflight(cwd, offline, { env, commandRunner });
    expect(check(result, 'Checkout #1 cleanliness')).toMatchObject({ status: 'unverified', detail: expect.stringContaining(detail) });
    if ('filter' in override || 'entries' in override) expect(commandRunner.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
  });

  it.each([[null, 'Detached HEAD'], ['refs/heads/other', 'A different checked-out branch']])(
    'distinguishes a matching baseline commit from the checked-out branch (%s)', async (headRef, detail) => {
      const result = await runPreflight(cwd, offline, { env, commandRunner: commandFixture({ headRef }) });
      expect(check(result, 'Checkout #1 base branch')).toMatchObject({ status: 'pass', detail: expect.stringContaining(detail) });
    },
  );

  it.each([
    ['!! .nyc_output/processinfo/index.json', 'pass'],
    ['!! .nyc_output/local-config.json', 'fail'],
    ['?? .nyc_output/processinfo/index.json', 'fail'],
  ])('excludes only recognized ignored coverage output (%s)', async (entry, expected) => {
    const result = await runPreflight(cwd, offline, { env, commandRunner: commandFixture({ status: `## main\0${entry}\0` }) });
    expect(check(result, 'Checkout #1 cleanliness')?.status).toBe(expected);
  });

  it('rejects hardlinked coverage output before querying Git status', async () => {
    const reports = join(target, '.nyc_output', 'processinfo');
    await mkdir(reports, { recursive: true });
    await link(join(target, 'package.json'), join(reports, 'index.json'));
    const commandRunner = commandFixture();
    const result = await runPreflight(cwd, offline, { env, commandRunner });
    expect(check(result, 'Checkout #1 cleanliness')).toMatchObject({ status: 'fail', detail: expect.stringContaining('unsafe') });
    expect(commandRunner.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
  });

  it('does not claim cleanliness when generated output exceeds the scan budget', async () => {
    const inspect = vi.spyOn(generatedOutput, 'assertSafeGeneratedOutput')
      .mockRejectedValueOnce(new generatedOutput.GeneratedOutputBudgetExceededError());
    const commandRunner = commandFixture();
    const result = await runPreflight(cwd, offline, { env, commandRunner });
    expect(inspect).toHaveBeenCalledWith(target, 4096);
    expect(check(result, 'Checkout #1 cleanliness')).toMatchObject({ status: 'unverified', detail: expect.stringContaining('inspection limit') });
    expect(commandRunner.mock.calls.some(([, args]) => args.includes('status'))).toBe(false);
  });

  it('does not confuse a present probe entry point with a verified installation', async () => {
    await writeFile(join(target, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run' } }));
    await mkdir(join(target, 'node_modules', 'vitest'), { recursive: true });
    const binary = join(target, 'node_modules', 'vitest', 'vitest.mjs');
    await writeFile(binary, 'throw new Error("must not run");');
    const commandRunner = commandFixture();
    const result = await runPreflight(cwd, offline, { env, commandRunner });
    expect(check(result, 'Checkout #1 probe runner entry')?.status).toBe('pass');
    expect(check(result, 'Checkout #1 installed readiness')?.status).toBe('unverified');
    expect(check(result, 'Checkout #1 clean install compatibility')?.status).toBe('unverified');
    expect(commandRunner.mock.calls.filter(([name]) => name === 'npm').map(([, args]) => args[0]))
      .toEqual(['--version', 'config', 'config', 'config']);
    expect(await readFile(binary, 'utf8')).toBe('throw new Error("must not run");');
  });

  it('only reads SonarQube Cloud in live mode and reports a blocked Omega state path without writing', async () => {
    await writeFile(join(cwd, '.omega'), 'do not change');
    const commandRunner = commandFixture();
    const omegaRunner = vi.fn<OmegaPromptRunner>();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ valid: true }))
      .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'OK' } }));
    const result = await runPreflight(cwd, { ...offline, live: true }, { env, commandRunner, fetchImpl, omegaRunner });
    expect(check(result, 'Omega state')?.status).toBe('fail');
    expect(check(result, 'Omega model')?.status).toBe('unverified');
    expect(check(result, 'SonarQube authentication')?.status).toBe('pass');
    expect(check(result, 'SonarQube checkout #1')?.status).toBe('pass');
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(await readFile(join(cwd, '.omega'), 'utf8')).toBe('do not change');
    const urls = fetchImpl.mock.calls.map(([url, options]) => {
      expect(options?.method ?? 'GET').toBe('GET');
      expect(options?.body).toBeUndefined();
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(options?.redirect).toBe('error');
      return String(url);
    });
    expect(urls).toEqual(['https://sonarcloud.io/api/authentication/validate',
      'https://sonarcloud.io/api/qualitygates/project_status?branch=main&projectKey=fixture-project']);
  });
});
