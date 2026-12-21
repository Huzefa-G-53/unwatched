import { AsyncLocalStorage } from 'node:async_hooks';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { stateDirectory, stateFile } from '../integrations/state-files.js';

export type ShiftFields = Readonly<Record<string, string | number | boolean | null>>;
export type ShiftEvent = (category: string, fields?: ShiftFields) => Promise<void>;

export const shiftEvents = new AsyncLocalStorage<ShiftEvent | undefined>();

type CandidateLogIdentity = { repoId: string; packageName: string; currentVersion: string; targetVersion: string };

export function candidateShiftEvent(write: ShiftEvent | undefined, candidate: CandidateLogIdentity): ShiftEvent | undefined {
  if (!write) return undefined;
  const identity = { repo: candidate.repoId, pkg: candidate.packageName, from: candidate.currentVersion, to: candidate.targetVersion };
  let attempts = 0;
  return (category, fields) => write(category, { ...fields, ...identity,
    ...(category === 'TIRION_ATTEMPT' ? { attempt: ++attempts } : {}) });
}

const errorClasses = ['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError'];
const errorMessages = new Map([
  ['ECONNREFUSED', 'Connection refused'], ['ECONNRESET', 'Connection reset'], ['ENOTFOUND', 'Host not found'],
  ['EAI_AGAIN', 'Temporary DNS failure'], ['ETIMEDOUT', 'Request timed out'], ['EACCES', 'Access denied'],
  ['EPERM', 'Operation not permitted'], ['ENOENT', 'Required file or executable not found'], ['ENOSPC', 'Storage is full'],
]);

export function safeShiftError(error: unknown, fallback: string): ShiftFields {
  // Exception text may contain prompts, diffs, or third-party responses. Log only known diagnostics.
  const errorClass = error instanceof Error && errorClasses.includes(error.name) ? error.name : 'Error';
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : '';
  const message = errorMessages.get(code);
  return { errorClass, code: message ? code : 'UNCLASSIFIED', message: message ?? fallback };
}

export function pathInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

export async function createShiftLogger(path: string, outside: readonly string[], secrets: readonly (string | undefined)[], now = Date.now) {
  if (path.split(/[/\\]/).includes('..') || !/^[a-z0-9][a-z0-9_.-]*\.log$/i.test(basename(path))) throw new Error('Invalid shift log path');
  const file = resolve(path);
  if (outside.some(root => pathInside(file, root))) throw new Error('Shift log inside managed repository');
  await stateDirectory(dirname(file), true);
  await stateFile(file);
  const credentials = [...new Set([...secrets, process.env.GITHUB_TOKEN, process.env.SONAR_TOKEN, process.env.NIGHTSHIFT_LLM_API_KEY, process.env.OPENAI_API_KEY, process.env.OMNIROUTE_API_KEY])]
    .filter((secret): secret is string => Boolean(secret))
    .map(secret => ({ secret, prefixes: matchingPrefixes(secret) }));
  let tail = Promise.resolve();
  let timestamp = Number.NEGATIVE_INFINITY;
  return (runId: string, pass: number): ShiftEvent => (category, fields = {}) => {
    const operation = tail.then(async () => {
      await stateDirectory(dirname(file));
      const values = Object.entries(fields).map(([key, value]) => `${key}=${String(value)}`).join(' ');
      timestamp = Math.max(timestamp, now());
      const line = `[${new Date(timestamp).toISOString()}] [shift:${runId}] [PASS ${pass}] [${category}]${values ? ` ${values}` : ''}`;
      await appendLine(file, `${Array.from(redactLine(line, credentials), printable).join('')}\n`);
    });
    tail = operation.catch(() => undefined);
    return operation;
  };
}

export function trackShiftLogFailures() {
  let failures = 0;
  return { count: () => failures, wrap: (write: ShiftEvent | undefined): ShiftEvent => async (...args) => {
    try {
      if (!write) { failures++; return; }
      await write(...args);
    } catch { failures++; }
  } };
}

function advanceMatch(secret: string, prefixes: Int32Array, matched: number, character: string): number {
  while (matched > 0 && secret.charAt(matched) !== character) matched = prefixes[matched - 1] ?? 0;
  return matched + Number(secret.charAt(matched) === character);
}

function matchingPrefixes(secret: string): Int32Array {
  const prefixes = new Int32Array(secret.length);
  for (let i = 1; i < secret.length; i++) {
    prefixes[i] = advanceMatch(secret, prefixes, prefixes[i - 1] ?? 0, secret.charAt(i));
  }
  return prefixes;
}

function redactLine(line: string, credentials: readonly { secret: string; prefixes: Int32Array }[]): string {
  const boundaries = new Int32Array(line.length + 1);
  // Record every match in the original line, including overlaps, before replacing their union.
  for (const { secret, prefixes } of credentials) markMatches(line, secret, prefixes, boundaries);
  const output: string[] = [];
  let active = 0;
  for (let i = 0; i < line.length; i++) {
    const previous = active;
    active += boundaries[i] ?? 0;
    if (!active) output.push(line.charAt(i));
    else if (!previous) output.push('[REDACTED]');
  }
  return output.join('');
}

function markMatches(line: string, secret: string, prefixes: Int32Array, boundaries: Int32Array): void {
  let matched = 0;
  for (let i = 0; i < line.length; i++) {
    matched = advanceMatch(secret, prefixes, matched, line.charAt(i));
    if (matched !== secret.length) continue;
    const end = i + 1;
    const start = end - matched;
    boundaries[start] = (boundaries[start] ?? 0) + 1;
    boundaries[end] = (boundaries[end] ?? 0) - 1;
    matched = prefixes[matched - 1] ?? 0;
  }
}

function printable(character: string): string {
  const code = character.charCodeAt(0);
  return code < 32 || code === 127 || code === 0x2028 || code === 0x2029 ? ' ' : character;
}

async function appendLine(file: string, line: string): Promise<void> {
  const existing = await stateFile(file);
  const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
  const flags = constants.O_WRONLY | constants.O_APPEND | noFollow | (existing ? 0 : constants.O_CREAT | constants.O_EXCL);
  const handle = await open(file, flags, 0o600);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!await stateFile(file)) throw new Error('Shift log disappeared');
    // Windows path stats and handle stats can use different IDs. Compare two handles.
    const verification = await open(file, constants.O_RDONLY | noFollow);
    try {
      const current = await verification.stat({ bigint: true });
      if (!current.isFile() || !opened.isFile() || opened.nlink !== 1n || opened.ino !== current.ino || opened.dev !== current.dev) {
        throw new Error('Shift log identity changed');
      }
      if (!await stateFile(file)) throw new Error('Shift log disappeared');
      await handle.writeFile(line, 'utf8');
    } finally { await verification.close(); }
  } finally { await handle.close(); }
}

export async function withShutdownSignal<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try { return await work(controller.signal); }
  finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
