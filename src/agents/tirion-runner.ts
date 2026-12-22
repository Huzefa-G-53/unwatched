import { requireSafeTls, UnsafeTlsConfiguration } from '../config/tls-policy.js';
import { runCommand, sanitizeChildEnv } from '../engine/process-runner.js';
import type { CommandRunner, ProcessResult } from '../engine/process-runner.js';
import { ProcessTerminationUnconfirmed, terminateProcessTree } from '../engine/process-tree.js';
import { credentialRedactor, object } from './analyst-safety.js';
import { shiftEvents } from '../runs/shift-logger.js';

export type TirionExecutor = (...args: Parameters<CommandRunner>) => Promise<ProcessResult & {
  /** Executor certifies no writer remains and excluded execution inputs are unchanged. */
  safeToReplay?: true;
}>;

export interface TirionRepairOptions {
  worktreePath: string;
  prompt: string;
  executor?: TirionExecutor;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  credentialValues?: readonly string[];
  onSpawn?: NonNullable<Parameters<CommandRunner>[2]['onSpawn']>;
}

export interface TirionRepairResult extends ProcessResult {
  safeToReplay?: true;
  writerStopped?: true;
  transportFailure?: 'connection-lost' | 'permission-denied';
  kind: 'exit' | 'signal' | 'native-timeout' | 'uncertain-exit' | 'launch-failed';
}

export const repairOutputLimit = 32_768;

/** Check the saved binding without starting the server or returning its configuration. */
export async function hasTirionSonarBinding(worktreePath: string, name = 'sonarqube', executor: TirionExecutor = runCommand): Promise<boolean> {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,63}$/.test(name)) return false;
  try {
    const result = await executor('tirion', ['mcp', 'show', '--json', name], {
      cwd: worktreePath, env: sanitizeChildEnv(process.env), timeoutMs: 15_000, maxOutputBytes: 4096,
    });
    return result.exitCode === 0 && !result.timedOut;
  } catch { return false; }
}

export function repairRedactor(env = process.env, extra: readonly string[] = []): (text: string) => string {
  const sanitized = sanitizeChildEnv(env);
  return credentialRedactor([...extra, ...Object.keys(env).filter((key) => !Object.hasOwn(sanitized, key)).map((key) => env[key])]);
}

function structuredFailure(result: ProcessResult): TirionRepairResult['transportFailure'] {
  if (result.timedOut || result.signal || result.exitCode === null || result.exitCode <= 0 || Buffer.byteLength(result.stdout) > repairOutputLimit) return undefined;
  try {
    const receipt = object(JSON.parse(result.stdout));
    if (receipt?.schema_version !== 1 || receipt.exit_code !== result.exitCode) return undefined;
    if (receipt.exit_classification === 'permission_fail') return 'permission-denied';
    if (receipt.exit_classification === 'connection_lost') return 'connection-lost';
  } catch { /* A non-envelope is not evidence of a transport failure. */ }
  return undefined;
}

function pidGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error instanceof Error && 'code' in error && error.code === 'ESRCH'; }
}

function classifyExit(result: ProcessResult): TirionRepairResult['kind'] {
  if (result.timedOut) return 'native-timeout';
  if (result.signal) return 'signal';
  if (result.exitCode === null || result.exitCode === 130 || result.exitCode === 143) return 'uncertain-exit';
  return 'exit';
}

/** The configured Tirion policy and MCP binding apply; this adapter is not an OS sandbox. */
export async function runTirionRepair({ worktreePath, prompt, executor = runCommand, timeoutMs = 600_000,
  env = process.env, credentialValues, onSpawn }: TirionRepairOptions): Promise<TirionRepairResult> {
  try {
    requireSafeTls(env);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error();
    const redact = repairRedactor(env, credentialValues);
    // The process runner owns the deadline and tree cleanup. The CLI deadline is a later backstop.
    const cliTimeoutSeconds = Math.ceil(timeoutMs / 1000) + 10;
    let nativePid: number | undefined;
    const recordSpawn: TirionRepairOptions['onSpawn'] = executor === runCommand
      ? async (pid, job) => { nativePid = pid; await onSpawn?.(pid, job); } : onSpawn;
    const observed = await executor('tirion', ['--mode', 'build', '--access', 'workspace', '--prompt', '-', '--format', 'result-json',
      '--ephemeral', '--prompt-permission-mode', 'fail-on-ask', '--timeout', String(cliTimeoutSeconds)], {
      cwd: worktreePath, timeoutMs, env: sanitizeChildEnv(env), stdin: redact(prompt), maxOutputBytes: repairOutputLimit, ...(recordSpawn ? { onSpawn: recordSpawn } : {}),
    });
    const kind = classifyExit(observed);
    const transportFailure = structuredFailure(observed);
    await shiftEvents.getStore()?.('TIRION_ATTEMPT', { durationMs: Math.round(observed.durationMs), exitCode: observed.exitCode, kind,
      ...(transportFailure ? { transportFailure } : {}) });
    const timedOut = observed.timedOut || observed.exitCode === 143;
    const excerpt = (text: string) => {
      if (timedOut || Buffer.byteLength(text) > repairOutputLimit) return '';
      const safe = redact(text);
      return Buffer.byteLength(safe) <= repairOutputLimit ? safe : '';
    };
    const nativeTransient = nativePid !== undefined && transportFailure !== 'permission-denied' &&
      (kind === 'native-timeout' || kind === 'signal' || observed.exitCode === 75 || transportFailure === 'connection-lost');
    if (process.platform !== 'win32' && nativePid !== undefined && nativeTransient && kind !== 'native-timeout') {
      if (!await terminateProcessTree(nativePid) || !pidGone(nativePid)) {
        throw new ProcessTerminationUnconfirmed();
      }
    }
    if (process.platform !== 'win32' && nativePid !== undefined && kind === 'native-timeout' && !pidGone(nativePid)) throw new ProcessTerminationUnconfirmed();
    // A Windows native result requires a drained Job Object receipt. On other hosts
    // explicitly drain the native process group for a permission failure as well.
    let writerStopped = false;
    if (kind === 'exit' && transportFailure === 'permission-denied') {
      if (nativePid !== undefined) {
        writerStopped = process.platform === 'win32' || (await terminateProcessTree(nativePid) && pidGone(nativePid));
        if (!writerStopped) throw new ProcessTerminationUnconfirmed();
      } else writerStopped = observed.safeToReplay === true;
    }
    return { ...observed, ...(nativeTransient ? { safeToReplay: true } : {}), ...(writerStopped ? { writerStopped: true } : {}), kind, timedOut,
      ...(transportFailure ? { transportFailure } : {}), stdout: excerpt(observed.stdout), stderr: excerpt(observed.stderr) };
  } catch (error) {
    if (error instanceof ProcessTerminationUnconfirmed) throw error;
    await shiftEvents.getStore()?.('TIRION_ATTEMPT', { durationMs: 0, exitCode: null, kind: 'launch-failed' });
    return { kind: 'launch-failed', exitCode: null, timedOut: false, durationMs: 0, stdout: '', stderr: error instanceof UnsafeTlsConfiguration ? error.message : 'Unable to launch headless Tirion' };
  }
}
