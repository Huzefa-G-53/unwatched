import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { detectTestRunner } from '../src/agents/analyst-context.js';
import { npmInspectionEnv, npmStrictSsl, requireSafeNpm } from '../src/engine/npm-config.js';
import { runCommand } from '../src/engine/process-runner.js';
import { parseTestCommand, runStageCommand, unsupportedNpmContext } from '../src/engine/stage-command.js';
import { readStageAOutput, runStageA } from '../src/engine/stage-runner.js';

let cwd: string;
let root: string;
let child: string;

async function put(path: string, content: string) {
  const file = path.startsWith('root/') ? join(root, path.slice('root/'.length)) : join(cwd, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'nightshift-npm-context-'));
  root = join(cwd, 'root-10112233-4455-4677-8899-aabbccddeeff');
  child = join(root, 'app');
  for (const key of Object.keys(process.env)) {
    if (/^npm_config_(?:workspace|workspaces|include_workspace_root|global|strict_ssl)$/i.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv('npm_config_userconfig', join(cwd, 'user.npmrc'));
  vi.stubEnv('npm_config_globalconfig', join(cwd, 'global.npmrc'));
  await put('user.npmrc', '');
  await put('global.npmrc', '');
  await put('root/package.json', JSON.stringify({ name: 'root-fixture', workspaces: ['app'], scripts: { test: 'node --test root.cjs' } }));
  await put('root/root.cjs', 'console.log("ROOT_SCRIPT");');
  await put('root/app/package.json', JSON.stringify({ name: 'child-fixture', scripts: { test: 'node ./node_modules/mocha/bin/mocha' } }));
  await put('root/app/node_modules/mocha/bin/mocha', 'console.log("WORKSPACE_SCRIPT");');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function nativeTest(cwd: string, ...args: string[]) {
  return runCommand('npm', ['test', ...args, '--offline', '--logs-max=0'], { cwd, env: npmInspectionEnv(process.env) });
}

it('verifies and executes only the root test, including boolean false and explicit --no-workspaces', async () => {
  for (const command of ['npm test', 'npm test --no-workspaces']) {
    if (command.endsWith('--no-workspaces')) vi.stubEnv('NPM_CONFIG_WORKSPACES', 'true');
    const result = await runStageCommand(root, parseTestCommand(command));
    expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('ROOT_SCRIPT') });
    expect(result.stdout).not.toContain('WORKSPACE_SCRIPT');
    await expect(detectTestRunner(root, { testCommand: command })).resolves.toBe('node-test');
  }
  vi.stubEnv('NPM_CONFIG_WORKSPACES', 'false');
  vi.stubEnv('npm_config_include_workspace_root', 'false');
  await expect(nativeTest(root)).resolves.toMatchObject({ exitCode: 0, stdout: expect.stringContaining('ROOT_SCRIPT') });
  await expect(runStageCommand(root, ['npm', 'test'])).resolves.toMatchObject({ exitCode: 0, stdout: expect.stringContaining('ROOT_SCRIPT') });
}, 45_000);

it.each(['inherited', 'all including root', 'explicit', 'implicit', 'project npmrc', 'user npmrc', 'global npmrc'])(
  'does not verify or execute a root script when npm would select a workspace (%s)', async (mode) => {
    const args = mode === 'explicit' ? ['--workspace=app'] : [];
    const directory = mode === 'implicit' ? child : root;
    if (mode === 'inherited') vi.stubEnv('NpM_CoNfIg_WoRkSpAcE', 'app');
    if (mode === 'all including root') {
      vi.stubEnv('NPM_CONFIG_WORKSPACES', 'true');
      vi.stubEnv('npm_config_include_workspace_root', 'true');
    }
    const configFiles: Record<string, string> = { 'project npmrc': 'root/.npmrc', 'user npmrc': 'user.npmrc', 'global npmrc': 'global.npmrc' };
    const file = configFiles[mode];
    if (file) await put(file, 'workspace=app\n');
    const actual = await nativeTest(directory, ...args);
    expect(actual).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('WORKSPACE_SCRIPT') });
    expect(actual.stdout.includes('ROOT_SCRIPT')).toBe(mode === 'all including root');
    await expect(detectTestRunner(directory, { testCommand: ['npm', 'test', ...args].join(' ') })).resolves.toBe('unknown');
    await expect(runStageCommand(directory, ['npm', 'test', ...args])).rejects.toThrow(unsupportedNpmContext);
    if (mode === 'inherited') {
      const stage = await runStageA(directory, { id: 'fixture', name: 'Fixture', localPath: directory,
        repoUrl: 'https://example.invalid/fixture', sonarProjectKey: 'fixture', baseBranch: 'main', maxOpenPrs: 1, testCommand: 'npm test' });
      expect(stage.result).toMatchObject({ classification: 'BASELINE_FAIL', existingTestsPassed: false });
      expect(readStageAOutput(stage, directory, text => text)?.suiteStderr).toBe(unsupportedNpmContext);
    }
  }, 30_000,
);

it.each(['app', 'false'])('fails closed on a conflicting workspace selector (%s)', async (workspace) => {
  vi.stubEnv('npm_config_workspace', workspace);
  vi.stubEnv('npm_config_workspaces', 'false');
  const actual = await nativeTest(root);
  expect(actual.exitCode).not.toBe(0);
  expect(actual.stdout).not.toMatch(/ROOT_SCRIPT|WORKSPACE_SCRIPT/);
  await expect(detectTestRunner(root, { testCommand: 'npm test' })).resolves.toBe('unknown');
  await expect(runStageCommand(root, ['npm', 'test'])).rejects.toThrow(unsupportedNpmContext);
});

it('detects npmrc strict-ssl=false locally and does not expose other settings', async () => {
  await put('root/.npmrc', 'strict-ssl=false\n//example.invalid/:_authToken=fixture-must-not-leak\n');
  await expect(npmStrictSsl(root)).resolves.toBe('unsafe');
  const error = await requireSafeNpm(root).catch((reason: unknown) => reason);
  expect(String(error)).toContain('TLS certificate verification is disabled');
  expect(String(error)).not.toContain('fixture-must-not-leak');
  await put('root/.npmrc', 'strict-ssl=true\n');
  await expect(requireSafeNpm(root)).resolves.toBeUndefined();
});
