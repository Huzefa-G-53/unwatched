import { performance } from 'node:perf_hooks';
import { MigrationAnalystError } from '../agents/analyst-errors.js';
import { analystModelObservation } from '../integrations/analyst-model-observation.js';
import type { AnalystModelObservation } from '../integrations/analyst-model-observation.js';
import { candidateBudget, ExecutionStopped } from '../execution-budget.js';
import type { AnalystFailureClass, AnalystFailureEvidence, AnalystOperation, AnalystPhase } from '../contracts/analyst-diagnostics.js';

export class AnalystWorkflowFailure extends Error {
  constructor(readonly evidence: AnalystFailureEvidence, readonly durable: boolean) {
    super(evidence.failureClass);
  }
  get code() { return this.evidence.failureClass; }
}

export function checkpointFailure(prior?: AnalystFailureEvidence): AnalystWorkflowFailure {
  return new AnalystWorkflowFailure({ attempt: 0, retryCount: 0, elapsedMs: 0, responseReceived: null,
    reservationStarted: null, probeExecutionStarted: null, writerLaunched: null, terminationVerified: null, ...prior,
    ...(prior && prior.failureClass !== 'CHECKPOINT_FAILED' ? { observedFailureClass: prior.failureClass } : {}),
    operation: prior?.operation ?? 'analyst-checkpoint', phase: 'checkpoint', failureClass: 'CHECKPOINT_FAILED', safelyIsolated: false }, false);
}

function classification(error: unknown, operation: AnalystOperation, model: AnalystModelObservation): [AnalystFailureClass, AnalystPhase] {
  if (error instanceof ExecutionStopped) return ['EXECUTION_CANCELLED', 'model'];
  if (!(error instanceof MigrationAnalystError)) return ['UNKNOWN_ANALYST_FAILURE', 'analysis'];
  switch (error.code) {
    case 'OMEGA_FAILED': return [model.failure?.failureClass ?? (operation === 'behavioral-probe' ? 'PROBE_GENERATION_FAILED' : 'UNKNOWN_ANALYST_FAILURE'), 'model'];
    case 'PLAN_INVALID': return ['SCHEMA_VALIDATION_FAILED', 'validation'];
    case 'PROBE_INVALID': return ['PROBE_VALIDATION_FAILED', 'validation'];
    case 'PROBE_FAILED': case 'BASELINE_FAILED': return ['PROBE_VALIDATION_FAILED', 'probe-execution'];
    case 'PROBE_SETUP': case 'PROBE_PATH': return ['PROBE_SETUP_FAILED', 'probe-setup'];
    case 'CHECKPOINT_FAILED': return ['CHECKPOINT_FAILED', 'checkpoint'];
    default: return ['UNKNOWN_ANALYST_FAILURE', 'analysis'];
  }
}

export function analystOperation(operation: AnalystOperation) {
  const started = performance.now();
  const effects = { reservationStarted: false as boolean | null, probeExecutionStarted: false,
    writerLaunched: false, terminationVerified: null as boolean | null };
  const model: AnalystModelObservation = { attempt: 0, retryCount: 0, responseReceived: null,
    mayRetry: () => effects.reservationStarted === false && !effects.writerLaunched };
  return { effects, run: <T>(work: () => Promise<T>) => analystModelObservation.run(model, work),
    failure(error: unknown): AnalystFailureEvidence {
      const [failureClass, phase] = classification(error, operation, model);
      const stop = (error instanceof ExecutionStopped ? error.reason : model.failure?.stop) ?? candidateBudget.getStore()?.stop()?.reason;
      return { operation, phase, failureClass, attempt: model.attempt, retryCount: model.retryCount,
        elapsedMs: Math.min(86_400_000, Math.round(performance.now() - started)), responseReceived: model.responseReceived,
        ...effects, safelyIsolated: false, ...(stop ? { stop } : {}),
        ...(model.failure?.timeoutSource && phase === 'model' ? { timeoutSource: model.failure.timeoutSource } : {}) };
    } };
}

export function isolationEligible(evidence: AnalystFailureEvidence): boolean {
  const writerSettled = evidence.writerLaunched === false ||
    (evidence.writerLaunched === true && evidence.terminationVerified === true);
  if (typeof evidence.reservationStarted !== 'boolean' || typeof evidence.probeExecutionStarted !== 'boolean' || !writerSettled) {
    return false;
  }
  if (evidence.operation !== 'behavioral-probe' &&
    (evidence.reservationStarted || evidence.probeExecutionStarted || evidence.writerLaunched)) return false;
  return evidence.failureClass !== 'CHECKPOINT_FAILED' && evidence.failureClass !== 'UNKNOWN_ANALYST_FAILURE' &&
    !(evidence.failureClass === 'EXECUTION_CANCELLED' && !evidence.stop);
}
