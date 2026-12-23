const categories = ['MATCHED', 'RUNNER_NOISE', 'UNEXPLAINED_SUITE_OUTPUT', 'SUITE_FAILED', 'PROBE_FAILED',
  'PROBE_OUTPUT_CHANGED', 'COMPILE_FAILURE', 'RUNTIME_FAILURE', 'EXECUTION_INCOMPLETE', 'CHECKOUT_CHANGED', 'INSTALL_FAILED'] as const;
const executions = ['passed', 'failed', 'not-run', 'incomplete'] as const;
const changes = ['same', 'runner-noise', 'changed', 'not-compared'] as const;
const skipReasons = ['no-testable-breaking-changes', 'no-grounded-behavior', 'unsupported-runner', 'not-configured', 'verification-stopped', 'cases-not-observed'] as const;
export type ProbeSkipReason = typeof skipReasons[number];
export interface StageDiagnostics {
  category: typeof categories[number];
  suite: typeof executions[number];
  suiteCount: number | null;
  probe: typeof executions[number];
  probeSkipReason?: ProbeSkipReason;
  suiteOutput: typeof changes[number];
  probeOutput: typeof changes[number];
}

const kinds = ['exit', 'signal', 'native-timeout', 'uncertain-exit', 'launch-failed', 'unconfirmed'] as const;
const transports = ['connection-lost', 'permission-denied'] as const;
const boundaries = ['repair-launch', 'repair-transport', 'repair-verification'] as const;
export interface RepairDiagnostics {
  exitCode: number | null;
  kind: typeof kinds[number];
  transport?: typeof transports[number];
  transportAttempts: number;
  boundary: typeof boundaries[number];
}

export interface EngineeringDiagnostics {
  baselineCount?: number | null;
  raw?: StageDiagnostics;
  repaired?: StageDiagnostics;
  repairs?: RepairDiagnostics[];
  sonarRepair?: true;
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error('Invalid verification diagnostics');
  }
  return value as Record<string, unknown>;
}
function choice<T extends string>(value: unknown, values: readonly T[]): T {
  const match = values.find(item => item === value);
  if (!match) throw new Error('Invalid verification diagnostic category');
  return match;
}
function count(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) throw new Error('Invalid verification count');
  return value;
}
export function decodeProbeSkipReason(value: unknown): ProbeSkipReason { return choice(value, skipReasons); }
export function decodeStageDiagnostics(value: unknown): StageDiagnostics {
  const row = record(value, ['category', 'suite', 'suiteCount', 'probe', 'probeSkipReason', 'suiteOutput', 'probeOutput']);
  return { category: choice(row.category, categories), suite: choice(row.suite, executions), suiteCount: row.suiteCount === null ? null : count(row.suiteCount),
    probe: choice(row.probe, executions), suiteOutput: choice(row.suiteOutput, changes), probeOutput: choice(row.probeOutput, changes),
    ...(row.probeSkipReason === undefined ? {} : { probeSkipReason: decodeProbeSkipReason(row.probeSkipReason) }) };
}
export function decodeRepairDiagnostics(value: unknown): RepairDiagnostics {
  const row = record(value, ['exitCode', 'kind', 'transport', 'transportAttempts', 'boundary']);
  return { exitCode: row.exitCode === null ? null : count(row.exitCode, 0xffffffff), kind: choice(row.kind, kinds),
    transportAttempts: count(row.transportAttempts, 3), boundary: choice(row.boundary, boundaries),
    ...(row.transport === undefined ? {} : { transport: choice(row.transport, transports) }) };
}
export function decodeEngineeringDiagnostics(value: unknown): EngineeringDiagnostics {
  const row = record(value, ['baselineCount', 'raw', 'repaired', 'repairs', 'sonarRepair']);
  if (row.repairs !== undefined && (!Array.isArray(row.repairs) || row.repairs.length > 3)) throw new Error('Invalid repair diagnostics');
  if (row.sonarRepair !== undefined && row.sonarRepair !== true) throw new Error('Invalid Sonar diagnostics');
  return { ...(row.baselineCount === undefined ? {} : { baselineCount: row.baselineCount === null ? null : count(row.baselineCount) }),
    ...(row.raw === undefined ? {} : { raw: decodeStageDiagnostics(row.raw) }),
    ...(row.repaired === undefined ? {} : { repaired: decodeStageDiagnostics(row.repaired) }),
    ...(row.sonarRepair ? { sonarRepair: true } : {}),
    ...(Array.isArray(row.repairs) ? { repairs: row.repairs.map(decodeRepairDiagnostics) } : {}) };
}
