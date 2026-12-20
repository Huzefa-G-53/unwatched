import { runCommand, sanitizeChildEnv } from '../engine/process-runner.js';
import type { CommandRunner, ProcessResult } from '../engine/process-runner.js';
import { credentialRedactor } from './analyst-safety.js';

export type TirionExecutor = CommandRunner;

export interface TirionRepairOptions {
  worktreePath: string;
  prompt: string;
  executor?: TirionExecutor;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  credentialValues?: readonly string[];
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

/** The configured Tirion policy and MCP binding apply; this adapter is not an OS sandbox. */
export async function runTirionRepair({ worktreePath, prompt, executor = runCommand, timeoutMs = 600_000,
  env = process.env, credentialValues }: TirionRepairOptions): Promise<ProcessResult> {
  try {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) throw new Error();
    const redact = repairRedactor(env, credentialValues);
    // The CLI takes whole seconds. Subsecond requests rely on the native deadline alone.
    const observed = await executor('tirion', ['--mode', 'build', '--access', 'workspace', '--prompt', '-', '--format', 'result-json',
      '--ephemeral', '--prompt-permission-mode', 'fail-on-ask', '--timeout', String(Math.max(1, Math.floor(timeoutMs / 1000) - 1))], {
      cwd: worktreePath, timeoutMs, env: sanitizeChildEnv(env), stdin: redact(prompt), maxOutputBytes: repairOutputLimit,
    });
    const timedOut = observed.timedOut || observed.exitCode === 143;
    const excerpt = (text: string) => {
      if (timedOut || Buffer.byteLength(text) > repairOutputLimit) return '';
      const safe = redact(text);
      return Buffer.byteLength(safe) <= repairOutputLimit ? safe : '';
    };
    return { ...observed, timedOut, stdout: excerpt(observed.stdout), stderr: excerpt(observed.stderr) };
  } catch {
    return { exitCode: null, timedOut: false, durationMs: 0, stdout: '', stderr: 'Unable to launch headless Tirion' };
  }
}
