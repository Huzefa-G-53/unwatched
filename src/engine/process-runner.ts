import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { candidateBudget } from '../execution-budget.js';
import { access } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { runWindowsJob } from './windows-job.js';
import type { WindowsJobEvidence } from './windows-job.js';
import { performance } from 'node:perf_hooks';
import { confirmChildClosure, ProcessTerminationUnconfirmed, terminateProcessTree } from './process-tree.js';

export interface ProcessOptions {
  cwd: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  /** Persist the process identity before releasing input to the child. */
  onSpawn?: (pid: number, windowsJob?: WindowsJobEvidence) => Promise<void>;
  /** Omit a stream entirely if its UTF-8 capture exceeds this limit. */
  maxOutputBytes?: number;
}

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  signal?: NodeJS.Signals;
}

export type CommandRunner = (command: string, args: readonly string[], options: ProcessOptions) => Promise<ProcessResult>;

export function sanitizeChildEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(baseEnv).filter(([name]) => !(/^(?:NIGHTSHIFT_LLM_|OPENAI_|OMNIROUTE_)/i.test(name) ||
    /(?:_SECRET|_TOKEN|_API_KEY)$/i.test(name))));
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

function captureStream(stream: NodeJS.ReadableStream | null, limit = Infinity): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream?.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
  });
  return () => Buffer.concat(chunks).toString('utf8');
}

export const runCommand: CommandRunner = async (command, args, {
  cwd, timeoutMs = 60_000, env = process.env, stdin, maxOutputBytes, onSpawn, signal: explicitSignal,
}) => {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error('timeoutMs must be a positive integer within the timer limit');
  }
  const safeEnv = sanitizeChildEnv(env);
  const [file, argv] = await resolveCommand(command, args, safeEnv);
  const budget = candidateBudget.getStore();
  budget?.checkpoint();
  explicitSignal?.throwIfAborted();
  const signal = explicitSignal && budget ? AbortSignal.any([explicitSignal, budget.signal]) : explicitSignal ?? budget?.signal;
  if (budget?.wallTimer) timeoutMs = Math.max(1, Math.min(timeoutMs, budget.remaining()));
  if (process.platform === 'win32' && (onSpawn || explicitSignal)) {
    return runWindowsJob(file, argv, { cwd, timeoutMs, ...(onSpawn ? { onSpawn } : {}), ...(signal ? { signal } : {}), ...(stdin === undefined ? {} : { stdin }),
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) }, safeEnv);
  }
  const start = performance.now();
  return new Promise<ProcessResult>((resolve, reject) => {
    const stdio: ['ignore' | 'pipe', 'pipe', 'pipe'] = [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'];
    const child = spawn(file, argv, { cwd, env: safeEnv, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio });
    child.stdin?.on('error', () => { /* A child may exit without reading its input. */ });

    const stdout = captureStream(child.stdout, maxOutputBytes);
    const stderr = captureStream(child.stderr, maxOutputBytes);
    const closed = new Promise<void>(done => child.once('close', () => done()));
    let deadlineFired = false;
    const complete = (exitCode: number | null, timedOut: boolean, signal?: NodeJS.Signals): void => {
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
      resolve({ exitCode, stdout: timedOut && maxOutputBytes !== undefined ? '' : stdout(),
        stderr: timedOut && maxOutputBytes !== undefined ? '' : stderr(), durationMs: performance.now() - start, timedOut,
        ...(signal ? { signal } : {}) });
    };
    async function cleanupTimeout(reportTimeout = true): Promise<void> {
      const pid = child.pid;
      const [terminated, closure] = await Promise.all([
        pid === undefined ? Promise.resolve(false) : terminateProcessTree(pid), confirmChildClosure(closed),
      ]);
      if (!terminated || !closure) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          if (!closure) await confirmChildClosure(closed);
        }
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        throw new ProcessTerminationUnconfirmed();
      }
      if (!reportTimeout) throw new ProcessTerminationUnconfirmed();
      complete(null, true);
    }
    const interrupt = () => {
      if (deadlineFired) return;
      deadlineFired = true;
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
      void cleanupTimeout().catch(reject);
    };
    const timer = setTimeout(interrupt, timeoutMs);
    const listener = signal ? addAbortListener(signal, interrupt) : undefined;
    child.once('error', (error) => {
      if (deadlineFired) return;
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
      reject(error);
    });
    const pid = child.pid;
    const ready = onSpawn && pid !== undefined ? Promise.resolve().then(() => onSpawn(pid)) : Promise.resolve();
    void ready.then(() => {
      if (!deadlineFired) child.stdin?.end(stdin, 'utf8');
    }, () => {
      if (deadlineFired) return;
      deadlineFired = true;
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
      void cleanupTimeout(false).catch(reject);
    });
    child.once('close', (exitCode, signal) => {
      void ready.then(() => {
        if (!deadlineFired) complete(exitCode, false, signal ?? undefined);
      }, () => undefined);
    });
  });
};
