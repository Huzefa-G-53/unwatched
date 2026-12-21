import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { MAX_RETRIES, WIP_CAP, parseTargetRepoConfig } from '../contracts/schemas.js';
import type { TargetRepoConfig } from '../contracts/schemas.js';
import { httpUrl, list } from '../contracts/validation.js';

export interface GuardianConfig {
  repos: TargetRepoConfig[];
  repoSource: 'repos.json' | 'repos.example.json';
  dryRun: boolean;
  llmEndpoint: string | undefined;
  llmModel: string | undefined;
  llmApiKey: string | undefined;
  githubToken: string | undefined;
  sonarToken: string | undefined;
  sonarOrg: string | undefined;
  wipCap: number;
  maxRetries: number;
}

export interface AppConfig extends GuardianConfig {
  nightshiftLlmBaseUrl: string | undefined;
  nightshiftLlmModel: string | undefined;
  nightshiftLlmApiKey: string | undefined;
  sonarProjectKey: string | undefined;
  omegaStateDir: string;
}

export function missingPublishingSettings(config: Pick<AppConfig, 'githubToken' | 'sonarToken' | 'sonarOrg'>): string[] {
  const settings = { GITHUB_TOKEN: config.githubToken, SONAR_TOKEN: config.sonarToken, SONAR_ORG: config.sonarOrg };
  return Object.entries(settings).filter(([, value]) => !value?.trim()).map(([key]) => key);
}

export interface LoadConfigOptions {
  cwd?: string;
  dryRun?: boolean;
  env?: NodeJS.ProcessEnv;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function readConfigFile(cwd: string, name: string): Promise<string | undefined> {
  try {
    return await readFile(resolve(cwd, name), 'utf8');
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new Error(`Could not read ${name}`, { cause: error });
  }
}

function parseRepos(contents: string, source: GuardianConfig['repoSource']): TargetRepoConfig[] {
  let raw: unknown;
  try {
    raw = JSON.parse(contents);
  } catch (error) {
    throw new Error(`${source}: invalid JSON`, { cause: error });
  }
  const repos = list(parseTargetRepoConfig)(raw, source);
  if (repos.length === 0) throw new Error(`${source}: configure at least one repository`);
  if (new Set(repos.map((repo) => repo.id)).size !== repos.length) {
    throw new Error(`${source}: repository IDs must be unique`);
  }
  return repos;
}

function limit(value: string | undefined, key: string, min: number, max: number): number {
  if (value === undefined) return max;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${key}: expected an integer from ${min} to ${max}`);
  }
  return number;
}

function readEnv(contents: string, overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const file = parseEnv(contents);
  return { ...file, ...Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined)) };
}

export async function loadConfig({ cwd = process.cwd(), dryRun = false, env = process.env }: LoadConfigOptions = {}): Promise<AppConfig> {
  const settings = readEnv(await readConfigFile(cwd, '.env') ?? '', env);
  let repoSource: GuardianConfig['repoSource'] = 'repos.json';
  let contents = await readConfigFile(cwd, repoSource);
  if (contents === undefined && dryRun) {
    repoSource = 'repos.example.json';
    contents = await readConfigFile(cwd, repoSource);
  }
  if (contents === undefined) throw new Error(`${repoSource} not found; see repos.example.json or use --dry-run`);

  const endpoint = settings.NIGHTSHIFT_LLM_BASE_URL?.trim();
  const nightshiftLlmBaseUrl = endpoint ? httpUrl(endpoint, 'NIGHTSHIFT_LLM_BASE_URL') : undefined;
  const nightshiftLlmModel = settings.NIGHTSHIFT_LLM_MODEL?.trim() || undefined;
  const nightshiftLlmApiKey = settings.NIGHTSHIFT_LLM_API_KEY || undefined;
  return {
    repos: parseRepos(contents, repoSource), repoSource, dryRun,
    nightshiftLlmBaseUrl, nightshiftLlmModel, nightshiftLlmApiKey,
    llmEndpoint: nightshiftLlmBaseUrl, llmModel: nightshiftLlmModel, llmApiKey: nightshiftLlmApiKey,
    githubToken: settings.GITHUB_TOKEN || undefined,
    sonarToken: settings.SONAR_TOKEN || undefined,
    sonarOrg: settings.SONAR_ORG?.trim() || undefined,
    sonarProjectKey: settings.SONAR_PROJECT_KEY?.trim() || undefined,
    omegaStateDir: resolve(cwd, settings.OMEGA_STATE_DIR?.trim() || '.omega'),
    wipCap: limit(settings.WIP_CAP, 'WIP_CAP', 1, WIP_CAP),
    maxRetries: limit(settings.MAX_RETRIES, 'MAX_RETRIES', 0, MAX_RETRIES),
  };
}
