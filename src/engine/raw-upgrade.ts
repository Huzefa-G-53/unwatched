import { lstat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UpgradeCandidate } from '../contracts/schemas.js';
import type { ProcessOptions, ProcessResult } from './process-runner.js';
import { runCommand } from './process-runner.js';
import { npmInspectionEnv, requireSafeNpm } from './npm-config.js';
import { isPackageName, upgradeDifference } from './upgrade-identity.js';

type JsonObject = Record<string, unknown>;
export type Installer = (worktreePath: string, onSpawn?: ProcessOptions['onSpawn']) => Promise<ProcessResult>;

function asObject(value: unknown): JsonObject | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonObject : undefined;
}

async function readManifest(worktreePath: string) {
  const path = join(worktreePath, 'package.json');
  if (!(await lstat(path)).isFile()) throw new Error('package.json must be a regular file');
  const source = await readFile(path, 'utf8');
  const parsed: unknown = JSON.parse(source);
  const manifest = asObject(parsed);
  if (!manifest) throw new Error('package.json must contain a JSON object');
  return { path, source, manifest };
}

export async function hasBuildScript(worktreePath: string): Promise<boolean> {
  const { manifest } = await readManifest(worktreePath);
  const build = asObject(manifest.scripts)?.build;
  return typeof build === 'string' && build.trim().length > 0;
}

function targetSection(manifest: JsonObject, packageName: string): JsonObject {
  const sections = [asObject(manifest.dependencies), asObject(manifest.devDependencies)];
  const matches = sections.filter((section) => section && Object.hasOwn(section, packageName));
  const [section] = matches;
  if (matches.length !== 1 || !section || typeof section[packageName] !== 'string') {
    throw new Error('Target must appear once as a version string in dependencies or devDependencies');
  }
  return section;
}

function formatManifest(manifest: JsonObject, source: string): string {
  const indent = /\r?\n([ \t]+)"/.exec(source)?.[1] ?? '';
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const result = JSON.stringify(manifest, null, indent).replaceAll('\n', newline);
  return source.endsWith('\n') ? result + newline : result;
}

export const installRawDependencies: Installer = async (cwd, onSpawn) => {
  const env = npmInspectionEnv(process.env);
  await requireSafeNpm(cwd, env);
  return runCommand('npm', ['install', '--ignore-scripts', '--strict-ssl=true'], {
    cwd, env, timeoutMs: 300_000, ...(onSpawn ? { onSpawn } : {}),
  });
};

export async function applyRawUpgrade(worktreePath: string, candidate: UpgradeCandidate, installer: Installer = installRawDependencies): Promise<ProcessResult> {
  const { packageName, currentVersion, targetVersion } = candidate;
  if (!isPackageName(packageName) || !upgradeDifference(currentVersion, targetVersion)) {
    throw new Error('Raw upgrade requires a valid package name and an increased exact version');
  }
  const { path, source, manifest } = await readManifest(worktreePath);
  const section = targetSection(manifest, packageName);
  const current = section[packageName];
  if (typeof current !== 'string' || /^(?:file|link|workspace):/i.test(current)) {
    throw new Error('Raw upgrade does not replace local dependency links');
  }
  section[packageName] = targetVersion;
  await writeFile(path, formatManifest(manifest, source), 'utf8');
  return installer(worktreePath);
}
