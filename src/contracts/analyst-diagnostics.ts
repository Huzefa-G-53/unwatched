export const analystFailureReasons = {
  MODEL_TIMEOUT: 'The Analyst model request exceeded its local or upstream time limit.',
  PROVIDER_RATE_LIMITED: 'The model provider rejected the Analyst request due to rate limiting.',
  PROVIDER_UNAVAILABLE: 'The shared model provider could not serve the Analyst request.',
  AUTHENTICATION_FAILED: 'The model provider rejected the configured credentials or access.',
  PROVIDER_NOT_CONFIGURED: 'The shared model provider is not configured.',
  INVALID_MODEL_RESPONSE: 'The model did not return a usable text response.',
  SCHEMA_VALIDATION_FAILED: 'The Analyst plan did not satisfy the required schema.',
  PROBE_GENERATION_FAILED: 'The Analyst could not produce a behavioral probe.',
  PROBE_VALIDATION_FAILED: 'The behavioral probe was invalid or did not pass verification.',
  PROBE_SETUP_FAILED: 'The behavioral probe could not be safely prepared or executed.',
  CHECKPOINT_FAILED: 'The Analyst checkpoint or tool journal could not be verified; inspect durable state before resuming.',
  EXECUTION_CANCELLED: 'The Analyst operation stopped at the execution deadline or on cancellation.',
  UNKNOWN_ANALYST_FAILURE: 'The Analyst failed without enough evidence to classify the cause.',
} as const;

export type AnalystFailureClass = keyof typeof analystFailureReasons;
export type AnalystOperation = 'impact-analysis' | 'behavioral-probe' | 'analyst-checkpoint';
export type AnalystPhase = 'analysis' | 'model' | 'validation' | 'probe-setup' | 'probe-execution' | 'checkpoint';
export type AnalystStop = 'CANDIDATE_TIMEOUT' | 'OPERATOR_SHUTDOWN';

export interface AnalystFailureEvidence {
  operation: AnalystOperation;
  phase: AnalystPhase;
  failureClass: AnalystFailureClass;
  observedFailureClass?: AnalystFailureClass;
  attempt: number;
  retryCount: number;
  elapsedMs: number;
  responseReceived: boolean | null;
  reservationStarted: boolean | null;
  probeExecutionStarted: boolean | null;
  writerLaunched: boolean | null;
  terminationVerified: boolean | null;
  safelyIsolated: boolean;
  stop?: AnalystStop;
  timeoutSource?: 'local' | 'provider';
}

const operations = ['impact-analysis', 'behavioral-probe', 'analyst-checkpoint'] as const;
const phases = ['analysis', 'model', 'validation', 'probe-setup', 'probe-execution', 'checkpoint'] as const;
const flags = ['responseReceived', 'reservationStarted', 'probeExecutionStarted', 'writerLaunched', 'terminationVerified'] as const;
const keys = ['operation', 'phase', 'failureClass', 'observedFailureClass', 'attempt', 'retryCount', 'elapsedMs', ...flags, 'safelyIsolated', 'stop', 'timeoutSource'];

function validIsolation(row: Record<string, unknown>): boolean {
  if (row.safelyIsolated !== true) return true;
  if (typeof row.reservationStarted !== 'boolean' || typeof row.probeExecutionStarted !== 'boolean') return false;
  if (row.operation !== 'behavioral-probe') {
    return row.writerLaunched === false && !row.reservationStarted && !row.probeExecutionStarted;
  }
  return row.writerLaunched === false || (row.writerLaunched === true && row.terminationVerified === true);
}

export function decodeAnalystFailure(value: unknown): AnalystFailureEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Analyst failure evidence');
  const row = value as Record<string, unknown>;
  const count = (n: unknown, max: number) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max;
  if (Object.keys(row).some(key => !keys.includes(key)) || !operations.some(op => op === row.operation) ||
    !phases.some(phase => phase === row.phase) || typeof row.failureClass !== 'string' || !Object.hasOwn(analystFailureReasons, row.failureClass) ||
    (row.observedFailureClass !== undefined && (row.failureClass !== 'CHECKPOINT_FAILED' ||
      typeof row.observedFailureClass !== 'string' || !Object.hasOwn(analystFailureReasons, row.observedFailureClass))) ||
    !count(row.attempt, 16) || !count(row.retryCount, 1) || !count(row.elapsedMs, 86_400_000) ||
    flags.some(flag => row[flag] !== null && typeof row[flag] !== 'boolean') || typeof row.safelyIsolated !== 'boolean' ||
    (row.stop !== undefined && row.stop !== 'CANDIDATE_TIMEOUT' && row.stop !== 'OPERATOR_SHUTDOWN') ||
    (row.timeoutSource !== undefined && row.timeoutSource !== 'local' && row.timeoutSource !== 'provider') ||
    !validIsolation(row)) {
    throw new Error('Invalid Analyst failure evidence');
  }
  return row as unknown as AnalystFailureEvidence;
}

export function sharedAnalystFailure(evidence: AnalystFailureEvidence | undefined): boolean {
  return evidence?.safelyIsolated === true && !evidence.stop && (evidence.failureClass === 'PROVIDER_UNAVAILABLE' ||
    evidence.failureClass === 'PROVIDER_RATE_LIMITED' || evidence.failureClass === 'AUTHENTICATION_FAILED' || evidence.failureClass === 'PROVIDER_NOT_CONFIGURED');
}

export function analystFailureReason(evidence: AnalystFailureEvidence): string {
  const stop = evidence.stop === 'OPERATOR_SHUTDOWN' ? 'Operator shutdown' : evidence.stop === 'CANDIDATE_TIMEOUT' ? 'Candidate execution deadline' : undefined;
  const observed = evidence.observedFailureClass ? ` Observed before checkpoint verification: ${evidence.observedFailureClass}.` : '';
  return `${evidence.failureClass} (${evidence.operation}${evidence.timeoutSource ? `, ${evidence.timeoutSource} timeout` : ''}): ${stop ? `${stop}. ` : ''}${analystFailureReasons[evidence.failureClass]}${observed}${evidence.safelyIsolated ? '' : ' Isolation could not be verified.'}`;
}

/** Accept only the existing validated plan reason or a bounded, redacted summary. */
export function decodeAnalystDeferReason(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 600 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value) || !value.trim()) return undefined;
  return value;
}
