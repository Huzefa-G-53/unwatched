import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
import { performance } from 'node:perf_hooks';

export const CANDIDATE_BUDGET_MS = 45 * 60_000;
export const MODEL_BUDGET_MS = 240_000;
export const REVIEW_MODEL_BUDGET_MS = MODEL_BUDGET_MS;

export class ExecutionStopped extends Error {
  constructor(readonly reason: 'CANDIDATE_TIMEOUT' | 'OPERATOR_SHUTDOWN') { super(reason); }
}

export const candidateBudget = new AsyncLocalStorage<ReturnType<typeof createCandidateBudget> | undefined>();

export function createCandidateBudget(deadline: number, clock?: () => number, shutdown?: AbortSignal) {
  const now = clock ?? Date.now;
  const initial = Math.min(CANDIDATE_BUDGET_MS, Math.max(0, deadline - now()));
  const started = performance.now();
  const remaining = () => Math.max(0, Math.ceil(Math.min(deadline - now(), clock ? initial : initial - (performance.now() - started))));
  // Injected clocks advance at deterministic phase boundaries. Real runs also have an abort timer.
  const timer = clock ? new AbortController().signal : AbortSignal.timeout(initial);
  const signal = shutdown ? AbortSignal.any([timer, shutdown]) : timer;
  const stop = () => shutdown?.aborted ? new ExecutionStopped('OPERATOR_SHUTDOWN') :
    timer.aborted || remaining() === 0 ? new ExecutionStopped('CANDIDATE_TIMEOUT') : undefined;
  return { signal, remaining, stop, wallTimer: !clock, checkpoint: () => { const error = stop(); if (error) throw error; } };
}

export function candidateCheckpoint() { candidateBudget.getStore()?.checkpoint(); }

export function combineSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  return active.length > 1 ? AbortSignal.any(active) : active[0];
}

/** Only for side-effect-free calls. Checkout writers must complete their termination protocol. */
export async function boundedRead<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  try {
    const abort = new Promise<never>((_, reject) => { listener = addAbortListener(signal, () => reject(signal.reason)); });
    const result = await Promise.race([abort, work()]);
    signal.throwIfAborted();
    return result;
  } finally { listener?.[Symbol.dispose](); }
}
