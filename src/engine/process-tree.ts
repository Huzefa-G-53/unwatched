import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

export const uncertainWriterLease = new AsyncLocalStorage<() => void>();

export class ProcessTerminationUnconfirmed extends Error {
  constructor() {
    super('Process tree termination could not be confirmed');
    uncertainWriterLease.getStore()?.();
  }
}

export const treeCleanupMs = 5_000;

async function killWindowsTree(pid: number): Promise<boolean> {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) return false;
  return new Promise(resolve => {
    const killer = spawn(join(root, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore',
    });
    const finish = (confirmed: boolean) => {
      clearTimeout(timer);
      killer.removeListener('close', onClose);
      resolve(confirmed);
    };
    const onClose = (code: number | null) => finish(code === 0);
    const timer = setTimeout(() => {
      killer.kill();
      killer.unref();
      finish(false);
    }, treeCleanupMs);
    killer.once('error', () => finish(false));
    killer.once('close', onClose);
  });
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { process.kill(-pid, signal); return true; }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false;
    throw error;
  }
}

async function waitForGroup(pid: number, until: number): Promise<boolean> {
  while (signalGroup(pid, 0)) {
    if (performance.now() >= until) return false;
    await delay(25);
  }
  return true;
}

export async function terminateProcessTree(pid: number): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    if (process.platform === 'win32') return await killWindowsTree(pid);
    const start = performance.now();
    if (!signalGroup(pid, 'SIGTERM') || await waitForGroup(pid, start + 300)) return true;
    if (!signalGroup(pid, 'SIGKILL')) return true;
    return await waitForGroup(pid, start + treeCleanupMs);
  } catch { return false; }
}

export async function confirmChildClosure(closed: Promise<void>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([closed.then(() => true), new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), treeCleanupMs);
    })]);
  } finally { clearTimeout(timer); }
}
