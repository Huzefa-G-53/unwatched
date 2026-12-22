import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatCompletionsCompatibleProvider } from '@future-agi/omega-core';
import { FileMemoryStore } from '@future-agi/omega-memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config/loader.js';
import type { discoverDependencies } from '../src/engine/discovery.js';
import { runCommand } from '../src/engine/process-runner.js';
import type { CommandRunner } from '../src/engine/process-runner.js';
import { checkOmegaHealth, createOmegaRuntime, runOmegaPrompt } from '../src/integrations/omega-runtime.js';
import type { OmegaPromptRunner } from '../src/integrations/omega-runtime.js';
import { createSonarQubeClient } from '../src/integrations/sonarqube-client.js';
import { Journal } from '../src/runs/journal.js';

const env = {
  NIGHTSHIFT_LLM_BASE_URL: 'https://example.invalid/v1', NIGHTSHIFT_LLM_MODEL: 'fixture/model',
  NIGHTSHIFT_LLM_API_KEY: 'fixture-omega-key', SONAR_TOKEN: 'fixture-sonar-token',
  SONAR_ORG: 'fixture-org', GITHUB_TOKEN: 'fixture-github-token', SONAR_PROJECT_KEY: 'fixture_project',
};
const credentials = [env.NIGHTSHIFT_LLM_API_KEY, env.SONAR_TOKEN, env.GITHUB_TOKEN];
const leaked = `Authorization: Bearer ${credentials.join(' ')}`;
const repo = {
  id: 'fixture', name: 'Fixture', repoUrl: 'https://example.invalid/fixture', localPath: '.',
  baseBranch: 'release', testCommand: 'npm test', sonarProjectKey: 'fixture_project', maxOpenPrs: 1,
};
const processResult = (stdout = leaked) => ({ exitCode: 0, stdout, stderr: leaked, durationMs: 0, timedOut: false });
const doctorProcessResult = (command: string, args: readonly string[]) => {
  if (command === 'npm') return processResult(args[0] === 'config' && args[2] === 'strict-ssl' ? 'true\n' : '11.0.0\n');
  if (command === 'git') return processResult(args.includes('--version') ? 'git version 2.56.0\n' : 'true\r\n\r\n');
  if (command === 'tirion' && args[0] === '--version') return processResult('tirion 0.5.0\n');
  return processResult();
};
const noLeaks = (output: string) => {
  for (const credential of credentials) expect(output).not.toContain(credential);
  expect(output).not.toContain('Authorization');
};
const runId = (output: string): string => {
  const id = output.split('Run: ')[1];
  if (!id) throw new Error('Doctor did not provide a run ID');
  return id;
};

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'nightshift-integration-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true });
});

async function setRepos(repos = [repo], file = 'repos.json'): Promise<void> {
  await writeFile(join(cwd, file), JSON.stringify(repos));
}

const omegaSettings = () => ({
  omegaStateDir: join(cwd, '.omega'), nightshiftLlmBaseUrl: env.NIGHTSHIFT_LLM_BASE_URL,
  nightshiftLlmModel: env.NIGHTSHIFT_LLM_MODEL, nightshiftLlmApiKey: env.NIGHTSHIFT_LLM_API_KEY,
});

describe('integration configuration and Omega', () => {
  it('uses .env with process overrides and preserves the original model aliases', async () => {
    await setRepos();
    await writeFile(join(cwd, '.env'), [
      'NIGHTSHIFT_LLM_MODEL=from-file', `NIGHTSHIFT_LLM_BASE_URL=${env.NIGHTSHIFT_LLM_BASE_URL}`,
      `NIGHTSHIFT_LLM_API_KEY=${env.NIGHTSHIFT_LLM_API_KEY}`, 'SONAR_PROJECT_KEY=additional-project',
    ].join('\n'));
    const config = await loadConfig({ cwd, env: { NIGHTSHIFT_LLM_MODEL: 'from-env', OMEGA_STATE_DIR: 'state' } });
    expect(config.nightshiftLlmBaseUrl).toBe(config.llmEndpoint);
    expect(config.nightshiftLlmModel).toBe(config.llmModel);
    expect(config.nightshiftLlmApiKey).toBe(config.llmApiKey);
    expect(config).toMatchObject({ nightshiftLlmModel: 'from-env', omegaStateDir: join(cwd, 'state'), sonarProjectKey: 'additional-project' });
    expect((await loadConfig({ cwd, env: {} })).omegaStateDir).toBe(join(cwd, '.omega'));
  });

  it('does not select inherited OpenAI CLI settings for NightShift', async () => {
    await setRepos();
    const config = await loadConfig({ cwd, env: {
      OPENAI_BASE_URL: 'not-a-url', OPENAI_MODEL: 'unrelated-cli-model', OPENAI_API_KEY: 'unrelated-cli-key',
    } });
    expect(config.nightshiftLlmBaseUrl).toBeUndefined();
    expect(config.nightshiftLlmModel).toBeUndefined();
    expect(config.nightshiftLlmApiKey).toBeUndefined();
  });

  it.each(['ftp://example.invalid', 'not-a-url', `https://user:${env.NIGHTSHIFT_LLM_API_KEY}@example.invalid`])(
    'rejects an unsafe OpenAI-compatible LLM endpoint URL without echoing it', async (url) => {
      await setRepos();
      await expect(loadConfig({ cwd, env: { NIGHTSHIFT_LLM_BASE_URL: url } })).rejects.toThrow(
        /^NIGHTSHIFT_LLM_BASE_URL: expected an HTTP\(S\) URL without embedded credentials$/,
      );
    },
  );

  it('constructs real Omega components and sends the configured provider request through mock fetch', async () => {
    const fetchImpl = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const chunk = { id: 'fixture', choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }] };
      const body: unknown = JSON.parse(String(init?.body));
      if (typeof body === 'object' && body !== null && 'stream' in body && body.stream === true) {
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ id: 'fixture', choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }] });
    });
    const config = omegaSettings();
    const runtime = await createOmegaRuntime(config);
    expect(runtime.provider).toBeInstanceOf(ChatCompletionsCompatibleProvider);
    expect(runtime.memory).toBeInstanceOf(FileMemoryStore);
    expect(await readdir(config.omegaStateDir)).toEqual(['checkpoints', 'memory']);
    expect(await readdir(join(config.omegaStateDir, 'checkpoints'))).toEqual([]);
    expect(await readdir(join(config.omegaStateDir, 'memory'))).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(checkOmegaHealth(config, { live: true })).resolves.toMatchObject({ status: 'pass' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const call = fetchImpl.mock.calls[0];
    expect(String(call?.[0])).toBe('https://example.invalid/v1/chat/completions');
    expect(new Headers(call?.[1]?.headers).get('authorization')).toBe(`Bearer ${env.NIGHTSHIFT_LLM_API_KEY}`);
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ model: env.NIGHTSHIFT_LLM_MODEL });
    expect(call?.[1]?.redirect).toBe('error');
  });

  it('passes a one-turn prompt and abort signal to an injected runner only for live health', async () => {
    const runner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: 'OK' });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const config = omegaSettings();
    await expect(checkOmegaHealth(config, { runner })).resolves.toMatchObject({ status: 'pass' });
    expect(runner).not.toHaveBeenCalled();
    await expect(checkOmegaHealth(config, { live: true, runner })).resolves.toMatchObject({ status: 'pass' });
    expect(runner).toHaveBeenCalledOnce();
    expect(timeout).toHaveBeenCalledExactlyOnceWith(20_000);
    expect(runner).toHaveBeenCalledWith(expect.objectContaining({ memory: false }), 'Reply with exactly: OK',
      expect.objectContaining({ maxTurns: 1, maxModelCalls: 1, run: { signal: expect.any(AbortSignal) } }));
    runner.mockResolvedValue({ content: leaked });
    const mismatch = await checkOmegaHealth(config, { live: true, runner });
    expect(mismatch.status).toBe('fail');
    noLeaks(mismatch.detail);
  });

  it('returns promptly when a runner ignores cancellation and strips rejection details', async () => {
    const runtime = await createOmegaRuntime(omegaSettings());
    const controller = new AbortController();
    const runner = vi.fn<OmegaPromptRunner>(() => new Promise(() => {}));
    const options = { runtime, name: 'Fixture', instructions: 'Answer.', prompt: 'Check' };
    const pending = runOmegaPrompt({ ...options, runner, signal: controller.signal });
    controller.abort(new Error(leaked));
    await expect(pending).rejects.toThrow(/^Omega prompt timed out or was cancelled$/);
    runner.mockRejectedValue(new Error(leaked));
    await expect(runOmegaPrompt({ ...options, runner })).rejects.toThrow(/^Omega prompt failed$/);
  });

  it('distinguishes missing settings from blocked local storage', async () => {
    const config = { ...omegaSettings(), nightshiftLlmApiKey: undefined };
    await expect(checkOmegaHealth(config)).resolves.toMatchObject({ status: 'warn' });
    await expect(checkOmegaHealth(config, { live: true })).resolves.toMatchObject({ status: 'fail' });
    await writeFile(join(config.omegaStateDir, 'memory', 'file'), 'fixture');
    await expect(checkOmegaHealth({ ...config, omegaStateDir: join(config.omegaStateDir, 'memory', 'file') }))
      .resolves.toEqual({ status: 'fail', detail: 'Omega runtime or state directories could not be initialized' });
  });
});

describe('SonarQube Cloud client', () => {
  it('makes typed authentication, branch and pull request gate, and measure requests', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ valid: true }))
      .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'OK' } }))
      .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'ERROR' } }))
      .mockResolvedValueOnce(Response.json({ component: { measures: [{ metric: 'new_coverage', period: { value: '95' } }] } }));
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const client = createSonarQubeClient({ token: env.SONAR_TOKEN, fetchImpl });
    await expect(client.validateAuth()).resolves.toEqual({ valid: true });
    await expect(client.getQualityGateStatus('example:project', { branch: 'release/a & b' })).resolves.toEqual({ status: 'OK' });
    await expect(client.getQualityGateStatus('example:project', { pullRequest: '37' })).resolves.toEqual({ status: 'ERROR' });
    await expect(client.getProjectMeasures('example:project', { branch: 'main', metrics: ['new_coverage'] }))
      .resolves.toEqual([{ metric: 'new_coverage', periodValue: '95', value: undefined }]);
    const paths = fetchImpl.mock.calls.map(([url, options]) => {
      expect(options?.redirect).toBe('error');
      expect(options?.signal).toBeInstanceOf(AbortSignal);
      expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${env.SONAR_TOKEN}`);
      return String(url);
    });
    expect(paths).toEqual([
      'https://sonarcloud.io/api/authentication/validate',
      'https://sonarcloud.io/api/qualitygates/project_status?branch=release%2Fa+%26+b&projectKey=example%3Aproject',
      'https://sonarcloud.io/api/qualitygates/project_status?pullRequest=37&projectKey=example%3Aproject',
      'https://sonarcloud.io/api/measures/component?branch=main&component=example%3Aproject&metricKeys=new_coverage',
    ]);
    expect(timeout.mock.calls).toEqual([[15_000], [15_000], [15_000], [15_000]]);
  });

  it('keeps custom deployment paths and requires HTTPS before sending a token', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ valid: true }));
    expect(() => createSonarQubeClient({ baseUrl: 'http://example.invalid/sonar', token: env.SONAR_TOKEN, fetchImpl }))
      .toThrow(/^SonarQube bearer authentication requires HTTPS$/);
    expect(fetchImpl).not.toHaveBeenCalled();
    const client = createSonarQubeClient({ baseUrl: 'https://example.invalid/sonar', token: env.SONAR_TOKEN, fetchImpl });
    await expect(client.validateAuth()).resolves.toEqual({ valid: true });
    expect(String(fetchImpl.mock.calls[0]?.[0])).toBe('https://example.invalid/sonar/api/authentication/validate');
  });

  it('paginates project-relative issue selections and caps the returned issues', async () => {
    const sample = { component: 'project:src/a b.ts', rule: 'typescript:S1', message: 'Fixture', severity: 'MAJOR', line: 4 };
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ paging: { total: 600 }, issues: Array.from({ length: 500 }, (_, i) => ({ ...sample, key: `key-${i}` })) }))
      .mockResolvedValueOnce(Response.json({ paging: { total: 600 }, issues: [{ ...sample, key: 'key-500' }, { ...sample, key: 'excess' }] }));
    const client = createSonarQubeClient({ organization: env.SONAR_ORG, baseUrl: 'https://example.invalid', fetchImpl });
    const issues = await client.getProjectIssues('project', { filePaths: ['src/a b.ts'], maxItems: 501, pullRequest: '42' });
    expect(issues).toHaveLength(501);
    expect(issues.at(-1)).toEqual({ ...sample, key: 'key-500' });
    const [first, second] = fetchImpl.mock.calls.map(([url]) => new URL(String(url)));
    expect(first?.pathname).toBe('/api/issues/search');
    expect(Object.fromEntries(first?.searchParams ?? [])).toEqual({
      componentKeys: 'project:src/a b.ts', resolved: 'false', organization: env.SONAR_ORG, pullRequest: '42', p: '1', ps: '500',
    });
    expect(second?.searchParams.get('p')).toBe('2');
    await expect(client.getProjectIssues('project', { maxItems: 0 })).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects ambiguous selectors before making any request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = createSonarQubeClient({ fetchImpl });
    const target = { branch: 'main', pullRequest: '1' };
    await expect(client.getQualityGateStatus('p', target)).rejects.toThrow('not both');
    await expect(client.getProjectIssues('p', target)).rejects.toThrow('not both');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ['authorization', () => new Response(leaked, { status: 403, headers: { Authorization: leaked } }), 'SonarQube authentication or authorization failed'],
    ['HTTP', () => new Response(leaked, { status: 503 }), 'SonarQube request failed (HTTP 503)'],
    ['timeout', () => { throw new DOMException(leaked, 'TimeoutError'); }, 'SonarQube request timed out'],
    ['network', () => { throw new Error(leaked, { cause: new Error(leaked) }); }, 'SonarQube request failed'],
    ['invalid JSON', () => new Response(leaked), 'SonarQube returned a malformed response'],
    ['invalid shape', () => Response.json({ valid: leaked }), 'SonarQube returned a malformed response'],
  ])('does not leak data on a %s error', async (_label, response, message) => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => response());
    const client = createSonarQubeClient({ token: env.SONAR_TOKEN, fetchImpl });
    const error: unknown = await client.validateAuth().catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', message);
    expect(error).not.toHaveProperty('cause');
    noLeaks(String(error));
  });
});

describe('doctor CLI', () => {
  it('blocks authenticated Sonar transport and non-dry CLI discovery under unsafe process TLS', async () => {
    const target = join(cwd, 'target');
    await mkdir(target);
    await setRepos([{ ...repo, localPath: target, baseBranch: 'main' }]);
    for (const args of [['init', '-b', 'main'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'baseline']]) {
      expect(await runCommand('git', args, { cwd: target })).toMatchObject({ exitCode: 0 });
    }
    vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
    try {
      const fetchImpl = vi.fn<typeof fetch>();
      const client = createSonarQubeClient({ token: env.SONAR_TOKEN, fetchImpl });
      const error = await client.validateAuth().catch((reason: unknown) => reason);
      expect(String(error)).toContain('TLS certificate verification is disabled');
      noLeaks(String(error));
      expect(fetchImpl).not.toHaveBeenCalled();
      const discover = vi.fn<typeof discoverDependencies>().mockResolvedValue([]);
      await expect(runCli(['run', '--local-only'], cwd, discover)).rejects.toThrow('NODE_TLS_REJECT_UNAUTHORIZED');
      expect(discover).not.toHaveBeenCalled();
      await expect(runCli(['run', '--dry-run'], cwd, discover)).resolves.toContain('Status: COMPLETED');
      expect(discover).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });
  it('warns on missing integration settings and example checkouts, without contacting services', async () => {
    await setRepos([{ ...repo, localPath: 'absent' }], 'repos.example.json');
    const fetchImpl = vi.fn<typeof fetch>();
    const omegaRunner = vi.fn<OmegaPromptRunner>();
    const commandRunner = vi.fn<CommandRunner>().mockImplementation(async (command, args) => doctorProcessResult(command, args));
    const output = await runCli(['doctor', '--dry-run'], cwd, undefined, { env: {}, fetchImpl, omegaRunner, commandRunner });
    expect(output).toContain('WARN');
    expect(output).toContain('Missing: NIGHTSHIFT_LLM_BASE_URL');
    expect(output).toContain('Missing: GITHUB_TOKEN');
    expect(output).toContain('Example checkout is not present');
    expect(output).not.toContain('FAIL');
    noLeaks(output);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(commandRunner.mock.calls.map(([command]) => command)).toEqual(['npm', 'git', 'tirion', 'npm', 'tirion']);
    expect(commandRunner).toHaveBeenCalledWith('tirion', ['--version'], expect.objectContaining({ env: {} }));
    expect(output).toContain('UNVERIFIED');
    expect(await readdir(cwd)).toEqual(['repos.example.json', 'runs']);
    const id = runId(output);
    const journal = Journal.open(cwd, id);
    expect(await journal.read()).toEqual([{
      runId: id, command: 'doctor', type: 'doctor_completed', repoCount: 1, timestamp: expect.any(String),
    }]);
    await expect(runCli(['resume', id], cwd)).resolves.toContain('inspected 1 event(s)');
    await expect(runCli(['report', id], cwd)).resolves.toContain('morning-report.md');
    expect(await readFile(join(cwd, 'runs', id, 'morning-report.md'), 'utf8')).toContain('Doctor preflight recorded');
  });

  it('checks each unique project on main and journals a hard failure without exposing secrets', async () => {
    await setRepos([repo, { ...repo, id: 'second', sonarProjectKey: 'second_project' }]);
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ valid: true }))
      .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'NONE' } }))
      .mockImplementationOnce(async () => { throw new Error(leaked); });
    const omegaRunner = vi.fn<OmegaPromptRunner>().mockRejectedValue(new Error(leaked));
    const commandRunner = vi.fn<CommandRunner>().mockImplementation(async (command, args) => doctorProcessResult(command, args));
    const error: unknown = await runCli(['doctor', '--live'], cwd, undefined, {
      env: { ...env, GIT_DIR: 'elsewhere', NODE_OPTIONS: leaked, PATH: 'fixture-bin' }, fetchImpl, omegaRunner, commandRunner,
    }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    const output = (error as Error).message;
    expect(output).toContain('No request was sent to the configured model provider');
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(output).toContain('main has no quality gate analysis');
    expect(output).toContain('Could not read the main quality gate');
    noLeaks(output);
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).search)).toEqual([
      '', '?branch=main&projectKey=fixture_project', '?branch=main&projectKey=second_project',
    ]);
    for (const [file, args, options] of commandRunner.mock.calls) {
      if (file === 'npm' && args[0] === 'config') {
        expect(options.env).toEqual({ PATH: 'fixture-bin', SONAR_ORG: env.SONAR_ORG, SONAR_PROJECT_KEY: env.SONAR_PROJECT_KEY });
      } else expect(options.env).toEqual({ PATH: 'fixture-bin' });
    }
    const events = await readFile(join(cwd, 'runs', runId(output), 'events.jsonl'), 'utf8');
    noLeaks(events);
    expect(JSON.parse(events)).toMatchObject({ command: 'doctor', type: 'doctor_completed', repoCount: 2 });
  });

  it.each([
    [false, 'Token was not accepted'], [true, 'main quality gate failed'],
  ])('fails live on rejected authentication or a failing gate (auth valid: %s)', async (valid, detail) => {
    await setRepos();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ valid }))
      .mockResolvedValueOnce(Response.json({ projectStatus: { status: 'ERROR' } }));
    const omegaRunner = vi.fn<OmegaPromptRunner>().mockResolvedValue({ content: 'OK' });
    const commandRunner = vi.fn<CommandRunner>().mockImplementation(async (command, args) => doctorProcessResult(command, args));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const result = runCli(['doctor', '--live'], cwd, undefined, { env, fetchImpl, omegaRunner, commandRunner });
    await expect(result).rejects.toThrow(detail);
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(valid ? 2 : 1);
    expect(log).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('fails an invalid config without running live checks and still journals completion', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const commandRunner = vi.fn<CommandRunner>().mockRejectedValue(new Error(leaked));
    await writeFile(join(cwd, 'repos.json'), leaked);
    const failure: unknown = await runCli(['doctor', '--live'], cwd, undefined, { env, fetchImpl, commandRunner })
      .catch((reason: unknown) => reason);
    expect(failure).toBeInstanceOf(Error);
    const output = (failure as Error).message;
    expect(output).toContain('Could not load configuration');
    expect(output).toContain('Could not run tirion');
    noLeaks(output);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await Journal.open(cwd, runId(output)).read()).toMatchObject([{ repoCount: 0, type: 'doctor_completed' }]);
  });

  it('prints help without running live checks or writing a journal', async () => {
    await setRepos();
    const fetchImpl = vi.fn<typeof fetch>();
    const commandRunner = vi.fn<CommandRunner>();
    const omegaRunner = vi.fn<OmegaPromptRunner>();
    await expect(runCli(['doctor', '--live', '--help'], cwd, undefined, { env, fetchImpl, commandRunner, omegaRunner }))
      .resolves.toContain('doctor [--dry-run | --live]');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(commandRunner).not.toHaveBeenCalled();
    expect(omegaRunner).not.toHaveBeenCalled();
    expect(await readdir(cwd)).toEqual(['repos.json']);
  });

  it('rejects conflicting flags without writing a journal', async () => {
    await expect(runCli(['doctor', '--live', '--dry-run'], cwd)).rejects.toThrow('doctor [--dry-run | --live]');
    await expect(readdir(cwd)).resolves.toEqual([]);
  });

  it('recognizes clean Git checkout and linked worktree roots without changing the index', async () => {
    const target = join(cwd, 'target');
    await mkdir(join(target, 'nested'), { recursive: true });
    const git = async (...args: string[]) => expect(await runCommand('git', args, { cwd: target })).toMatchObject({ exitCode: 0 });
    await git('init', '-b', 'main');
    await writeFile(join(target, 'package.json'), '{"scripts":{"test":"node --test"}}');
    await writeFile(join(target, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
    await writeFile(join(target, '.gitignore'), '.nyc_output/\n');
    await git('add', 'package.json', 'package-lock.json', '.gitignore');
    await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture');
    await git('worktree', 'add', '--detach', join(cwd, 'linked'));
    const reports = join(target, '.nyc_output', 'processinfo');
    await mkdir(reports, { recursive: true });
    await writeFile(join(reports, 'index.json'), '{}');
    const main = { ...repo, baseBranch: 'main', localPath: 'target' };
    await setRepos([main, { ...main, id: 'linked', localPath: 'linked' }, { ...main, id: 'nested', localPath: 'target/nested' }]);
    const indexPath = join(target, '.git', 'index');
    const index = await readFile(indexPath);
    const commandRunner: CommandRunner = (command, args, options) => command === 'git' || command === 'npm'
      ? runCommand(command, args, options) : Promise.resolve(doctorProcessResult(command, args));
    const output = runCli(['doctor'], cwd, undefined, { env: process.env, commandRunner });
    await expect(output).rejects.toThrow(/Checkout #1 +PASS[\s\S]*Checkout #2 +PASS[\s\S]*Checkout #3 +FAIL/);
    await expect(output).rejects.toThrow(/Checkout #1 cleanliness +PASS[\s\S]*Checkout #2 cleanliness +PASS/);
    expect(await readFile(indexPath)).toEqual(index);
    expect(await readdir(target)).toEqual(['.git', '.gitignore', '.nyc_output', 'nested', 'package-lock.json', 'package.json']);
    expect(await readFile(join(reports, 'index.json'), 'utf8')).toBe('{}');
  }, 20_000);
});
