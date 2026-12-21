import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { object } from '../agents/analyst-safety.js';
import { loadConfig, missingPublishingSettings } from '../config/loader.js';
import type { AppConfig } from '../config/loader.js';
import { tlsRemediation, unsafeTlsEnvironment } from '../config/tls-policy.js';
import { npmInspectionEnv, npmStrictSsl } from '../engine/npm-config.js';
import { runCommand, sanitizeChildEnv } from '../engine/process-runner.js';
import type { CommandRunner } from '../engine/process-runner.js';
import type { OmegaPromptRunner } from './omega-runtime.js';
import { boundedCommand, checkRepos, checkRow, npmTlsCheck } from './preflight-repo.js';
import type { Check } from './preflight-repo.js';
import { createSonarQubeClient } from './sonarqube-client.js';
import type { SonarGateStatus } from './sonarqube-client.js';
import { checkStoreFiles, stateDirectory, stateEntry } from './state-files.js';

export interface PreflightOptions {
  env?: NodeJS.ProcessEnv;
  commandRunner?: CommandRunner;
  fetchImpl?: typeof fetch;
  /** Kept for callers that inject a model runner; doctor never invokes it. */
  omegaRunner?: OmegaPromptRunner;
}

const CHILD_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'TMPDIR', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
]);
type Inspect = ReturnType<typeof boundedCommand>;

function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return sanitizeChildEnv(Object.fromEntries(Object.entries(env).filter(([name]) => CHILD_ENV_KEYS.has(name.toUpperCase()))));
}

function configChecks(config: AppConfig, live: boolean): Check[] {
  const provider = {
    NIGHTSHIFT_LLM_BASE_URL: config.nightshiftLlmBaseUrl, NIGHTSHIFT_LLM_MODEL: config.nightshiftLlmModel,
    NIGHTSHIFT_LLM_API_KEY: config.nightshiftLlmApiKey,
  };
  const publishing = missingPublishingSettings(config);
  const missing = [...Object.entries(provider).filter(([, value]) => !value?.trim()).map(([key]) => key),
    ...publishing.filter((key) => key !== 'GITHUB_TOKEN')];
  return [
    checkRow('Configuration', 'pass', `Loaded ${config.repoSource}`),
    missing.length ? checkRow('Integration settings', live ? 'fail' : 'warn', `Missing: ${missing.join(', ')}`)
      : checkRow('Integration settings', 'pass', 'Omega provider and SonarQube settings are present'),
    publishing.includes('GITHUB_TOKEN') ? checkRow('GitHub settings', 'warn', 'Missing: GITHUB_TOKEN')
      : checkRow('GitHub settings', 'unverified', 'GITHUB_TOKEN is set; repository access and write permissions were not checked'),
  ];
}

async function checkTools(cwd: string, inspect: Inspect): Promise<Check[]> {
  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  const node = major > 22 || (major === 22 && minor >= 18);
  const [npm, git, tirion] = await Promise.all([
    inspect(cwd, 'npm', ['--version', '--offline', '--logs-max=0', '--no-update-notifier']),
    inspect(cwd, 'git', ['--no-lazy-fetch', '--version']),
    inspect(cwd, 'tirion', ['--version']),
  ]);
  return [
    node ? checkRow('Node.js', 'pass', 'Running Node.js 22.18 or newer') : checkRow('Node.js', 'fail', 'Node.js 22.18 or newer is required'),
    npm?.exitCode === 0 && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(npm.stdout.trim())
      ? checkRow('npm', 'pass', 'CLI is available') : checkRow('npm', 'fail', 'Could not verify npm --version'),
    git?.exitCode === 0 && /^git version \d+\.\d+/.test(git.stdout.trim())
      ? checkRow('Git', 'pass', 'CLI supports local inspection without lazy fetching') : checkRow('Git', 'fail', 'Could not run Git with lazy fetching disabled'),
    tirion?.exitCode === 0 && /^tirion \d+\.\d+\.\d+/.test(tirion.stdout.trim())
      ? checkRow('Tirion', 'pass', 'CLI is available') : checkRow('Tirion', 'fail', 'Could not run tirion --version successfully'),
  ];
}

async function checkTirionMcp(cwd: string, inspect: Inspect): Promise<Check> {
  const label = 'Tirion SonarQube MCP';
  const result = await inspect(cwd, 'tirion', ['mcp', 'show', '--json', 'sonarqube'], 65_536);
  if (result?.exitCode === 0) {
    try {
      const receipt = object(JSON.parse(result.stdout));
      const binding = object(receipt?.data);
      if (receipt?.schema === 1 && receipt.command === 'mcp.show' && binding?.name === 'sonarqube') {
        if (binding.enabled === false) return checkRow(label, 'warn', 'The saved SonarQube binding is disabled');
        if (binding.enabled === true && binding.status === 'ok') {
          if (binding.requires_trust === true && binding.trust_status !== 'trusted' && binding.trust_status !== 'trusted-source') {
            return checkRow(label, 'unverified', 'A local binding was found, but workspace trust was not verified');
          }
          return checkRow(label, 'pass', 'An enabled binding was found in the doctor workspace; the server was not started');
        }
      }
    } catch { /* Unrecognized output is not evidence of a usable binding. */ }
  }
  return checkRow(label, 'unverified', 'Could not verify an enabled local binding without starting the server');
}

async function existingStateParent(path: string): Promise<string> {
  if (await stateEntry(path)) return stateDirectory(path);
  const parent = dirname(path);
  if (parent === path) throw new Error();
  return existingStateParent(parent);
}

async function checkOmegaState(path: string): Promise<Check> {
  const label = 'Omega state';
  try {
    const checkpoints = join(path, 'checkpoints');
    const memory = join(path, 'memory');
    for (const directory of [path, checkpoints, memory]) {
      await access(await existingStateParent(directory), constants.R_OK | constants.W_OK);
    }
    if (await stateEntry(checkpoints)) {
      const store = join(checkpoints, 'runs.json');
      await checkStoreFiles(store, [`${store}.checkpoints.jsonl`, `${store}.${process.pid}.tmp`]);
      await checkStoreFiles(`${store}.tool-journal.json`);
    }
    if (await stateEntry(memory)) {
      const store = join(memory, 'store.json');
      await checkStoreFiles(store, [`${store}.${process.pid}.tmp`, `${store}.reads.jsonl`, `${store}.key`]);
    }
    return checkRow(label, 'unverified', 'Existing state paths were inspected; runtime initialization and writes were not attempted');
  } catch {
    return checkRow(label, 'fail', 'Omega state includes an inaccessible or unsafe path');
  }
}

const GATE_RESULT: Record<SonarGateStatus, readonly [Check['status'], string]> = {
  OK: ['pass', 'main quality gate passed'],
  WARN: ['warn', 'main quality gate reported a warning'],
  ERROR: ['fail', 'main quality gate failed'],
  NONE: ['unverified', 'main has no quality gate analysis'],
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
  if (!token?.trim() || !organization) {
    return [...checks, checkRow('SonarQube Cloud', 'unverified', 'Authentication and quality gates were not checked because settings are incomplete')];
  }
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
  const { env = process.env, commandRunner = runCommand, fetchImpl } = dependencies;
  const inspect = boundedCommand(commandRunner, childEnv(env));
  const npmEnv = npmInspectionEnv(env);
  // The actual process can affect Node's TLS even when a caller supplies diagnostic configuration.
  const issue = unsafeTlsEnvironment(process.env) ?? unsafeTlsEnvironment(env);
  const tls = issue ? checkRow('Node and npm TLS environment', live ? 'fail' : 'warn', tlsRemediation(issue))
    : checkRow('Node and npm TLS environment', 'pass', 'No certificate-verification override detected in the process environment');
  const tools = await checkTools(cwd, inspect);
  let config: AppConfig;
  try {
    config = await loadConfig({ cwd, dryRun, env });
  } catch {
    const configuration = checkRow('Configuration', 'fail', 'Could not load configuration; check .env, repository settings, and limits');
    return { checks: [configuration, tls, ...tools], repoCount: 0 };
  }
  const npmTls = await npmStrictSsl(cwd, npmEnv, commandRunner);
  const checks = [...configChecks(config, live), tls, npmTlsCheck('NightShift npm TLS', npmTls, live), ...tools];
  if (tools.find(({ check }) => check === 'Tirion')?.status === 'pass') checks.push(await checkTirionMcp(cwd, inspect));
  checks.push(checkRow('Tirion headless repair', 'unverified', 'Model access, MCP connectivity, and workspace permissions were not tested'));
  checks.push(await checkOmegaState(config.omegaStateDir));
  checks.push(checkRow('Omega model', 'unverified', 'No request was sent to the configured model provider'));
  const repos = await checkRepos(config, cwd, inspect, npmEnv, commandRunner, live);
  checks.push(...repos);
  if (live && !issue && npmTls !== 'unsafe' && !repos.some(row => row.check.endsWith(' npm TLS') && row.status === 'fail')) {
    checks.push(...await checkSonar(config, fetchImpl));
  } else if (live) checks.push(checkRow('SonarQube Cloud', 'unverified', 'Live requests blocked by unsafe TLS settings'));
  else checks.push(checkRow('SonarQube Cloud', 'unverified', 'Live checks skipped; use --live to check authentication and quality gates'));
  return { checks, repoCount: config.repos.length };
}

export function formatPreflight(checks: readonly Check[]): string {
  const width = checks.reduce((size, check) => Math.max(size, check.check.length), 'Check'.length);
  const statusWidth = 'UNVERIFIED'.length;
  return [
    `${'Check'.padEnd(width)}  ${'Status'.padEnd(statusWidth)}  Detail`,
    ...checks.map(({ check, status, detail }) => `${check.padEnd(width)}  ${status.toUpperCase().padEnd(statusWidth)}  ${detail}`),
  ].join('\n');
}
