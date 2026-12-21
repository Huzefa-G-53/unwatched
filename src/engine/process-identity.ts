import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

export interface ProcessIdentity {
  recordedUptimeSec?: number;
  processStartTime?: string | null;
}

export function recordedPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 0x7fffffff;
}

export function validProcessIdentity(value: Record<string, unknown>): boolean {
  const { recordedUptimeSec: seconds, processStartTime: start } = value;
  return (seconds === undefined || (typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds >= 0)) &&
    (start === undefined || start === null || (typeof start === 'string' && /^[A-Za-z0-9: +.-]{1,64}$/.test(start)));
}

const run = promisify(execFile);

export function linuxStartTime(stat: string): string | undefined {
  const boundary = stat.lastIndexOf(')');
  if (boundary < 0) return undefined;
  const ticks = stat.slice(boundary + 1).trim().split(/\s+/)[19];
  return ticks && /^\d{1,24}$/.test(ticks) ? ticks : undefined;
}

async function lookup(pid: number): Promise<string | undefined> {
  if (!recordedPid(pid)) return undefined;
  const options = { timeout: 4_000, maxBuffer: 4096, windowsHide: true, encoding: 'utf8' as const };
  try {
    if (process.platform === 'linux') return linuxStartTime(await readFile(`/proc/${pid}/stat`, 'utf8'));
    if (process.platform === 'darwin') {
      const value = (await run('/bin/ps', ['-p', String(pid), '-o', 'lstart='], options)).stdout.trim();
      return value && validProcessIdentity({ processStartTime: value }) ? value : undefined;
    }
    const root = process.env.SystemRoot;
    if (process.platform === 'win32' && root && isAbsolute(root)) {
      const executable = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const command = `$p = Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}'; if ($p) { $p.CreationDate.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture) }`;
      const value = (await run(executable, ['-NoProfile', '-NonInteractive', '-Command', command], options)).stdout.trim();
      return /^\d{1,24}$/.test(value) ? value : undefined;
    }
  } catch { /* A missing process identity is never evidence of death. */ }
  return undefined;
}

let selfIdentity: Promise<string | undefined> | undefined;
export async function captureProcessIdentity(pid = process.pid): Promise<Required<ProcessIdentity>> {
  if (pid === process.pid) selfIdentity ??= lookup(pid);
  const recordedUptimeSec = Math.floor(uptime());
  return { recordedUptimeSec, processStartTime: (await (pid === process.pid ? selfIdentity : lookup(pid))) ?? null };
}

function exists(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return !(error instanceof Error && 'code' in error && error.code === 'ESRCH'); }
}

export type ProcessLiveness = 'alive' | 'missing' | 'rebooted' | 'reused';
export async function processLiveness(pid: unknown, identity: ProcessIdentity = {},
  { uptime: readUptime = uptime, exists: pidExists = exists, lookup: readStartTime = lookup }: {
    uptime?: typeof uptime;
    exists?: typeof exists;
    lookup?: typeof lookup;
  } = {}): Promise<ProcessLiveness> {
  if (!recordedPid(pid) || !validProcessIdentity({ ...identity })) return 'alive';
  if (identity.recordedUptimeSec !== undefined && readUptime() < identity.recordedUptimeSec) return 'rebooted';
  if (!pidExists(pid)) return 'missing';
  if (identity.processStartTime) {
    const current = await readStartTime(pid);
    if (current && current !== identity.processStartTime) return 'reused';
  }
  return 'alive';
}

export function parseProcessIdentity(row: Record<string, unknown>): ProcessIdentity {
  if (!validProcessIdentity(row)) throw new Error('Invalid process identity');
  const { recordedUptimeSec, processStartTime } = row;
  return { ...(typeof recordedUptimeSec === 'number' ? { recordedUptimeSec } : {}),
    ...(processStartTime === null || typeof processStartTime === 'string' ? { processStartTime } : {}) };
}
