import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { requireSafeTls, UnsafeTlsConfiguration } from '../config/tls-policy.js';
import { runCommand, sanitizeChildEnv } from './process-runner.js';
import type { CommandRunner } from './process-runner.js';

// Use npm's own precedence and workspace detection. Never return raw config output.
export function npmInspectionEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(sanitizeChildEnv(env)).filter(([key]) => !/^(?:NODE_OPTIONS$|GIT_)/i.test(key)));
}

async function inspectNpm(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, run: CommandRunner) {
  try {
    const result = await run(file, [...args, '--offline', '--logs-max=0', '--no-update-notifier'], {
      cwd, env, timeoutMs: 10_000, maxOutputBytes: 4096,
    });
    if (result.exitCode === 0 && !result.timedOut && !result.signal && !/\binvalid config\b/i.test(result.stderr)) {
      return result.stdout.trim();
    }
  } catch { /* An unreadable or ambiguous context is not evidence. */ }
}

export async function npmRootContext(cwd: string, file: string, disableWorkspaces: boolean,
  env = npmInspectionEnv(process.env), run: CommandRunner = runCommand): Promise<boolean> {
  const flag = disableWorkspaces ? ['--workspaces=false'] : [];
  const config = await inspectNpm(file, ['config', 'get', 'workspace', 'workspaces', 'include-workspace-root', 'global', ...flag], cwd, env, run);
  // npm refuses config get when explicit or implicit workspace selection is effective.
  if (!config || !/^workspace=\r?\nworkspaces=(?:null|false)\r?\ninclude-workspace-root=(?:true|false)\r?\nglobal=false$/.test(config)) return false;
  // A plain local manifest establishes the script source. Execution pins --prefix to
  // this directory; npm's human-readable prefix output redacts UUIDs in paths.
  try { return (await lstat(join(cwd, 'package.json'))).isFile(); }
  catch { return false; }
}

export async function npmStrictSsl(cwd: string, env = npmInspectionEnv(process.env), run: CommandRunner = runCommand) {
  const value = await inspectNpm('npm', ['config', 'get', 'strict-ssl'], cwd, env, run);
  return value === 'true' ? 'secure' : value === 'false' ? 'unsafe' : 'unverified';
}

export async function requireSafeNpm(cwd: string, env = npmInspectionEnv(process.env), run: CommandRunner = runCommand): Promise<void> {
  requireSafeTls(env);
  const status = await npmStrictSsl(cwd, env, run);
  if (status === 'unsafe') throw new UnsafeTlsConfiguration('Set npm strict-ssl=true or remove the override in the affected npm configuration.');
  if (status === 'unverified') throw new Error('Cannot verify npm TLS settings; registry access is blocked.');
}
