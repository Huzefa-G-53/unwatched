import { setTimeout as delay } from 'node:timers/promises';
import { boundedRead, candidateBudget, combineSignals } from '../execution-budget.js';

const transientStatuses = new Set([502, 503, 504]);
const transientCodes = new Set(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const maxRetryAfterMs = 3000;

export class TransientRemoteRead extends Error {
  constructor(message: string, readonly retryAfterMs = 100) { super(message); }
}

export function transientHttpRead(response: Response, message: string): TransientRemoteRead | undefined {
  if (transientStatuses.has(response.status)) return new TransientRemoteRead(message);
  if (response.status !== 429) return undefined;
  const value = response.headers.get('retry-after');
  if (!value) return undefined;
  const wait = /^\d{1,5}$/.test(value) ? Number(value) * 1000 :
    /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value) ? Date.parse(value) - Date.now() : NaN;
  if (Number.isFinite(wait) && wait >= 0 && wait <= maxRetryAfterMs) return new TransientRemoteRead(message, wait);
  return undefined;
}

export function transientTransport(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'TimeoutError') return true;
  if (!(error instanceof Error)) return false;
  return [error, error.cause].some(value => value !== null && typeof value === 'object' &&
    'code' in value && typeof value.code === 'string' && transientCodes.has(value.code));
}

export async function retryRead<T>(operation: () => Promise<T>, parent?: AbortSignal): Promise<T> {
  const budget = candidateBudget.getStore();
  budget?.checkpoint();
  const signal = combineSignals(parent, budget?.signal);
  try { return await operation(); }
  catch (error) {
    if (!(error instanceof TransientRemoteRead) || signal?.aborted || (budget && budget.remaining() <= error.retryAfterMs)) throw error;
    await delay(error.retryAfterMs, undefined, signal ? { signal } : {});
    budget?.checkpoint();
    return operation();
  }
}

export function remoteReadAttempt<T>(operation: (signal: AbortSignal) => Promise<T>, timeoutMs: number, message: string, parent?: AbortSignal): Promise<T> {
  const budget = candidateBudget.getStore();
  budget?.checkpoint();
  const timeout = AbortSignal.timeout(timeoutMs);
  const caller = combineSignals(parent, budget?.signal);
  const signal = combineSignals(caller, timeout)!;
  return boundedRead(signal, () => operation(signal)).catch((error: unknown) => {
    if (error instanceof TransientRemoteRead) throw error;
    if (!caller?.aborted && (timeout.aborted || transientTransport(error))) throw new TransientRemoteRead(message);
    throw error;
  });
}
