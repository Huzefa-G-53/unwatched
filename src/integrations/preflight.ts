import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { loadConfig } from '../config/loader.js';
import type { AppConfig } from '../config/loader.js';
import { runCommand, sanitizeChildEnv } from '../engine/process-runner.js';
import type { CommandRunner } from '../engine/process-runner.js';
import { checkOmegaHealth } from './omega-runtime.js';
import type { OmegaPromptRunner } from './omega-runtime.js';
import { createSonarQubeClient } from './sonarqube-client.js';
import type { SonarGateStatus } from './sonarqube-client.js';

export interface PreflightOptions {
  env?: NodeJS.ProcessEnv;
  commandRunner?: CommandRunner;
  fetchImpl?: typeof fetch;
  omegaRunner?: OmegaPromptRunner;
}

interface Check {
  check: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

const CHILD_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TMPDIR', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
]);
const PROCESS_TIMEOUT_MS = 10_000;

function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return sanitizeChildEnv(Object.fromEntries(Object.entries(env).filter(([name]) => CHILD_ENV_KEYS.has(name.toUpperCase()))));
}

function checkRow(check: string, status: Check['status'], detail: string): Check {
  return { check, status, detail };
}

function configChecks(config: AppConfig, live: boolean): Check[] {
  const requiredForLive = {
    NIGHTSHIFT_LLM_BASE_URL: config.nightshiftLlmBaseUrl, NIGHTSHIFT_LLM_MODEL: config.nightshiftLlmModel,
    NIGHTSHIFT_LLM_API_KEY: config.nightshiftLlmApiKey, SONAR_TOKEN: config.sonarToken, SONAR_ORG: config.sonarOrg,
  };
  const missing = Object.entries(requiredForLive).filter(([, value]) => !value?.trim()).map(([key]) => key);
  const checks = [checkRow('Configuration', 'pass', `Loaded ${config.repoSource}`)];
  if (missing.length) checks.push(checkRow('Integration settings', live ? 'fail' : 'warn', `Missing: ${missing.join(', ')}`));
  if (!config.githubToken?.trim()) checks.push(checkRow('GitHub settings', 'warn', 'Missing: GITHUB_TOKEN'));
  return checks;
}

async function checkTirion(cwd: string, env: NodeJS.ProcessEnv, run: CommandRunner): Promise<Check> {
  try {
    const result = await run('tirion', ['--version'], { cwd, env, timeoutMs: PROCESS_TIMEOUT_MS });
    if (result.exitCode === 0 && !result.timedOut) return checkRow('Tirion', 'pass', 'CLI is available');
  } catch {
    // The process error can contain system paths or credentials.
  }
  return checkRow('Tirion', 'fail', 'Could not run tirion --version successfully');
}

async function pathStatus(path: string): Promise<'directory' | 'missing' | 'invalid'> {
  try {
    return (await stat(path)).isDirectory() ? 'directory' : 'invalid';
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'invalid';
  }
}

async function isCheckoutRoot(cwd: string, env: NodeJS.ProcessEnv, run: CommandRunner): Promise<boolean> {
  try {
    // --show-prefix prints an empty line at the root, including in linked worktrees.
    const result = await run('git', ['rev-parse', '--is-inside-work-tree', '--show-prefix'], {
      cwd, env, timeoutMs: PROCESS_TIMEOUT_MS,
    });
    const stdout = result.stdout.replaceAll('\r\n', '\n');
    return !result.timedOut && result.exitCode === 0 && stdout === 'true\n\n';
  } catch {
    return false;
  }
}

async function checkRepos(config: AppConfig, cwd: string, env: NodeJS.ProcessEnv, run: CommandRunner): Promise<Check[]> {
  const checks: Check[] = [];
  for (const [index, repo] of config.repos.entries()) {
    const name = `Checkout #${index + 1}`;
    const path = resolve(cwd, repo.localPath);
    const status = await pathStatus(path);
    if (status === 'missing' && config.repoSource === 'repos.example.json') {
      checks.push(checkRow(name, 'warn', 'Example checkout is not present'));
    } else if (status === 'directory' && await isCheckoutRoot(path, env, run)) {
      checks.push(checkRow(name, 'pass', 'Git checkout root is valid'));
    } else {
      checks.push(checkRow(name, 'fail', 'localPath does not point to a valid Git checkout root'));
    }
  }
  return checks;
}

const GATE_RESULT: Record<SonarGateStatus, readonly [Check['status'], string]> = {
  OK: ['pass', 'main quality gate passed'],
  WARN: ['warn', 'main quality gate reported a warning'],
  ERROR: ['fail', 'main quality gate failed'],
  NONE: ['warn', 'main has no quality gate analysis'],
};

function sonarTargets(config: AppConfig): Map<string, string> {
  const targets = new Map<string, string>();
  if (config.sonarProjectKey) targets.set(config.sonarProjectKey, 'SonarQube optional project');
  for (const [index, repo] of config.repos.entries()) {
    if (!targets.has(repo.sonarProjectKey)) targets.set(repo.sonarProjectKey, `SonarQube checkout #${index + 1}`);
  }
  return targets;
}

async function checkSonar(config: AppConfig, fetchImpl: typeof fetch | undefined): Promise<Check[]> {
  const checks: Check[] = [];
  if (!config.sonarProjectKey) checks.push(checkRow('SonarQube optional project', 'warn', 'SONAR_PROJECT_KEY is not set'));
  const token = config.sonarToken;
  const organization = config.sonarOrg;
  if (!token?.trim() || !organization) return checks;
  const client = createSonarQubeClient({ token, organization, ...(fetchImpl ? { fetchImpl } : {}) });
  const authCheck = 'SonarQube authentication';
  try {
    const { valid } = await client.validateAuth();
    if (!valid) return [...checks, checkRow(authCheck, 'fail', 'Token was not accepted')];
  } catch {
    return [...checks, checkRow(authCheck, 'fail', 'Could not validate the token')];
  }
  checks.push(checkRow(authCheck, 'pass', 'Token accepted'));
  for (const [key, label] of sonarTargets(config)) {
    try {
      const { status } = await client.getQualityGateStatus(key, { branch: 'main' });
      checks.push(checkRow(label, ...GATE_RESULT[status]));
    } catch {
      checks.push(checkRow(label, 'fail', 'Could not read the main quality gate'));
    }
  }
  return checks;
}

export async function runPreflight(
  cwd: string, { live, dryRun }: { live: boolean; dryRun: boolean }, dependencies: PreflightOptions = {},
): Promise<{ checks: Check[]; repoCount: number }> {
  const { env = process.env, commandRunner = runCommand, fetchImpl, omegaRunner } = dependencies;
  const safeEnv = childEnv(env);
  let config: AppConfig;
  try {
    config = await loadConfig({ cwd, dryRun, env });
  } catch {
    const configuration = checkRow('Configuration', 'fail', 'Could not load configuration; check .env, repository settings, and limits');
    return { checks: [configuration, await checkTirion(cwd, safeEnv, commandRunner)], repoCount: 0 };
  }
  const checks = configChecks(config, live);
  const omega = await checkOmegaHealth(config, { live, ...(omegaRunner ? { runner: omegaRunner } : {}) });
  checks.push({ check: 'Omega', ...omega });
  if (live) checks.push(...await checkSonar(config, fetchImpl));
  else checks.push(checkRow('SonarQube Cloud', 'warn', 'Live checks skipped; use --live to check authentication and quality gates'));
  checks.push(await checkTirion(cwd, safeEnv, commandRunner));
  for (const checkout of await checkRepos(config, cwd, safeEnv, commandRunner)) checks.push(checkout);
  return { checks, repoCount: config.repos.length };
}

export function formatPreflight(checks: readonly Check[]): string {
  const width = checks.reduce((size, check) => Math.max(size, check.check.length), 'Check'.length);
  return [
    `${'Check'.padEnd(width)}  Status  Detail`,
    ...checks.map(({ check, status, detail }) => `${check.padEnd(width)}  ${status.toUpperCase().padEnd(6)}  ${detail}`),
  ].join('\n');
}
