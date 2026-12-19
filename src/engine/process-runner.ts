import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';

export interface ProcessOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

export type CommandRunner = (command: string, args: readonly string[], options: ProcessOptions) => Promise<ProcessResult>;

export function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(baseEnv).filter(([name]) => !/(?:_SECRET|_TOKEN|_API_KEY)$/i.test(name)));
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function windowsNpmEntry(env: NodeJS.ProcessEnv): Promise<string> {
  const inherited = envValue(env, 'NPM_EXECPATH');
  if (inherited && isAbsolute(inherited) && basename(inherited).toLowerCase() === 'npm-cli.js' && await exists(inherited)) {
    return inherited;
  }
  const pathEntries = (envValue(env, 'PATH') ?? '').split(delimiter).map((entry) => entry.replace(/^"|"$/g, ''));
  for (const directory of [dirname(process.execPath), ...pathEntries.filter(isAbsolute)]) {
    const cli = join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (await exists(cli)) return cli;
  }
  throw new Error('Cannot locate npm-cli.js for shell-free npm execution on Windows');
}

async function resolveCommand(command: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<[string, readonly string[]]> {
  if (process.platform !== 'win32') return [command, args];
  const name = command.toLowerCase();
  if (name === 'npm' || name === 'npm.cmd') return [process.execPath, [await windowsNpmEntry(env), ...args]];
  if (/\.(?:cmd|bat)$/i.test(command)) throw new Error('Batch commands are not supported; invoke their executable entry point directly');
  return [command, args];
}

export const runCommand: CommandRunner = async (command, args, { cwd, timeoutMs = 60_000, env = process.env }) => {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('timeoutMs must be a positive integer within the timer limit');
  }
  const safeEnv = sanitizeChildEnv(env);
  const [file, argv] = await resolveCommand(command, args, safeEnv);
  const start = performance.now();
  return new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(file, argv, { cwd, env: safeEnv, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const complete = (exitCode: number | null, timedOut: boolean): void => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, durationMs: performance.now() - start, timedOut });
    };
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      complete(null, true);
    }, timeoutMs);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (exitCode) => complete(exitCode, false));
  });
};
