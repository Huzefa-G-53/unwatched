import { AsyncLocalStorage } from 'node:async_hooks';
import { modelRequestDispatchState } from '@future-agi/omega-core';
import { candidateBudget, boundedRead } from '../execution-budget.js';
import type { AnalystFailureClass, AnalystFailureEvidence } from '../contracts/analyst-diagnostics.js';

interface ModelFailure {
  failureClass: AnalystFailureClass;
  responseReceived: boolean | null;
  timeoutSource?: AnalystFailureEvidence['timeoutSource'];
  stop?: AnalystFailureEvidence['stop'];
}

export interface AnalystModelObservation {
  attempt: number;
  retryCount: number;
  responseReceived: boolean | null;
  failure?: ModelFailure;
  mayRetry(): boolean;
}

export const analystModelObservation = new AsyncLocalStorage<AnalystModelObservation>();
const httpObservation = new AsyncLocalStorage<{ started?: boolean; status?: number; retryAfter?: boolean; transport?: string }>();
const networkCodes = ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'];

function field(error: unknown, key: string): unknown {
  return error && typeof error === 'object' ? (error as Record<string, unknown>)[key] : undefined;
}

function transport(error: unknown): string | undefined {
  const code = field(error, 'code') ?? field(field(error, 'cause'), 'code');
  return networkCodes.find(value => value === code);
}

// Observe only bounded facts at the HTTP boundary, before SDK wrappers discard the cause.
export async function observeAnalystFetch(work: () => Promise<Response>): Promise<Response> {
  const observation = httpObservation.getStore();
  if (!observation) return work();
  observation.started = true;
  try {
    const response = await work();
    observation.status = response.status;
    observation.retryAfter = response.headers.has('retry-after');
    return response;
  } catch (error) {
    const code = transport(error);
    if (code) observation.transport = code;
    throw error;
  }
}

function classify(error: unknown, signal: AbortSignal | undefined, http: NonNullable<ReturnType<typeof httpObservation.getStore>>): ModelFailure {
  const stopped = candidateBudget.getStore()?.stop();
  const status = http.status ?? field(error, 'status') ?? field(error, 'statusCode') ?? field(field(error, 'response'), 'status');
  const responseReceived = typeof status === 'number' || error instanceof SyntaxError ? true : http.started ? false : null;
  if (stopped) return { failureClass: 'EXECUTION_CANCELLED', responseReceived, stop: stopped.reason };
  if (signal?.aborted) return signal.reason?.name === 'TimeoutError'
    ? { failureClass: 'MODEL_TIMEOUT', responseReceived, timeoutSource: 'local' }
    : { failureClass: 'EXECUTION_CANCELLED', responseReceived };
  if (status === 401 || status === 403) return { failureClass: 'AUTHENTICATION_FAILED', responseReceived: true };
  if (status === 429) return { failureClass: 'PROVIDER_RATE_LIMITED', responseReceived: true };
  if (status === 408 || status === 504 || field(error, 'name') === 'TimeoutError' || /TIMEOUT|TIMEDOUT/.test(http.transport ?? transport(error) ?? '')) {
    return { failureClass: 'MODEL_TIMEOUT', responseReceived, timeoutSource: 'provider' };
  }
  if (status === 500 || status === 502 || status === 503 || http.transport || transport(error)) {
    return { failureClass: 'PROVIDER_UNAVAILABLE', responseReceived: responseReceived ?? false };
  }
  if (error instanceof SyntaxError) return { failureClass: 'INVALID_MODEL_RESPONSE', responseReceived };
  return { failureClass: 'UNKNOWN_ANALYST_FAILURE', responseReceived };
}

export async function runObservedAnalystModel<T extends { content: unknown }>(work: () => Promise<T>, signal: AbortSignal | undefined, scope: AnalystModelObservation): Promise<T> {
  for (;;) {
    scope.attempt++;
    scope.responseReceived = null;
    delete scope.failure;
    const http: NonNullable<ReturnType<typeof httpObservation.getStore>> = {};
    try {
      const result = await httpObservation.run(http, () => signal ? boundedRead(signal, work) : work());
      candidateBudget.getStore()?.checkpoint();
      scope.responseReceived = true;
      if (typeof result.content === 'string') return result;
      scope.failure = { failureClass: 'INVALID_MODEL_RESPONSE', responseReceived: true };
      throw new Error('Invalid Analyst model response');
    } catch (error) {
      const failure = scope.failure ?? classify(error, signal, http);
      scope.failure = failure;
      scope.responseReceived = failure.responseReceived;
      const status = http.status ?? field(error, 'status') ?? field(error, 'statusCode');
      const budget = candidateBudget.getStore();
      const dispatch = modelRequestDispatchState(error, true);
      // Retry a completed gateway rejection at most once in the same node and original signal window.
      // No retries for open requests, Retry-After, local timeouts, cancellation, or probe-side effects.
      if (scope.retryCount !== 0 || !scope.mayRetry() || !signal || signal.aborted || budget?.stop() ||
        (budget && budget.remaining() < 1000) || http.retryAfter || dispatch === true || dispatch === 'unknown' ||
        failure.failureClass !== 'PROVIDER_UNAVAILABLE' ||
        (status !== 502 && status !== 503)) throw error;
      scope.retryCount++;
    }
  }
}
