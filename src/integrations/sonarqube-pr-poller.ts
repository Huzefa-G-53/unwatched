import { boundedRead, candidateBudget, combineSignals } from '../execution-budget.js';
import { TransientRemoteRead } from './remote-read.js';
import { setTimeout as delay } from 'node:timers/promises';
import { credentialRedactor } from '../agents/analyst-safety.js';
import { redactSonarQubeCredential } from './sonarqube-client.js';
import type { createSonarQubeClient, SonarGateCondition, SonarIssue, SonarPullRequestAnalysis } from './sonarqube-client.js';

export type SonarPrClient = Pick<ReturnType<typeof createSonarQubeClient>, 'getPullRequestAnalysis' | 'getQualityGateDetails' | 'getProjectIssues'>;
export interface SonarPrGateSnapshot {
  status: 'OK' | 'ERROR' | 'NONE' | 'TIMEOUT';
  analyzedHeadSha: string | null;
  matchesExpectedHead: boolean;
  newIssuesCount?: number;
  analysisDate?: string;
  conditions: SonarGateCondition[];
  issues: SonarIssue[];
}
export interface SonarPrPollOptions {
  client: SonarPrClient;
  projectKey: string;
  pullRequest: string;
  expectedHeadSha: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  redact?: (text: string) => string;
}

const bounded = boundedRead;

async function exactSnapshot(options: SonarPrPollOptions, signal: AbortSignal, first: SonarPullRequestAnalysis): Promise<SonarPrGateSnapshot | undefined> {
  const { client, projectKey, pullRequest } = options;
  const target = { projectKey, pullRequest, signal };
  const gate = await bounded(signal, () => client.getQualityGateDetails(target));
  const issues = await bounded(signal, () => client.getProjectIssues(projectKey, { pullRequest, maxItems: 30, signal }));
  const last = await bounded(signal, () => client.getPullRequestAnalysis(target));
  if (last?.pullRequestKey !== pullRequest || last.commitSha !== first.commitSha || last.analysisDate !== first.analysisDate
    || last.qualityGateStatus !== first.qualityGateStatus || last.qualityGateStatus !== gate.status) return undefined;
  const redact = credentialRedactor(Object.entries(process.env).filter(([key]) => /_(?:SECRET|TOKEN|API_KEY)$/i.test(key)).map(([, value]) => value));
  const scrub = (text: string) => {
    const safe = redactSonarQubeCredential(client, text);
    return redact(options.redact?.(safe) ?? safe).slice(0, 1000);
  };
  const optional = (text: string | undefined) => text === undefined ? undefined : scrub(text);
  const newIssues = optional(gate.conditions.find(condition => condition.metricKey === 'new_violations')?.actualValue);
  const newIssuesCount = newIssues && /^\d{1,15}$/.test(newIssues) ? Number(newIssues) : undefined;
  return {
    ...(newIssuesCount === undefined ? {} : { newIssuesCount }),
    status: gate.status === 'WARN' ? 'NONE' : gate.status,
    analyzedHeadSha: first.commitSha, matchesExpectedHead: true, analysisDate: new Date(first.analysisDate).toISOString(),
    conditions: gate.conditions.slice(0, 30).map(({ status, metricKey, comparator, actualValue, errorThreshold }) => ({
      status, metricKey: scrub(metricKey), ...(comparator === undefined ? {} : { comparator: scrub(comparator) }),
      ...(actualValue === undefined ? {} : { actualValue: scrub(actualValue) }),
      ...(errorThreshold === undefined ? {} : { errorThreshold: scrub(errorThreshold) }),
    })),
    issues: issues.slice(0, 30).map(({ key, rule, component, message, line, severity }) => ({
      key: scrub(key), rule: scrub(rule), component: scrub(component), message: scrub(message), line, severity: optional(severity),
    })),
  };
}

export function resolveSonarPollTimeout(explicit?: number): number {
  if (explicit !== undefined) {
    if (!Number.isSafeInteger(explicit) || explicit < 1 || explicit > 1_800_000) throw new Error('Invalid SonarQube PR poll options');
    return explicit;
  }
  const value = process.env.SONAR_POLL_TIMEOUT_MS;
  if (value === undefined) return 600_000;
  const timeout = Number(value);
  if (value.length < 5 || value.length > 7 || /[^0-9]/.test(value) || timeout < 10_000 || timeout > 1_800_000) {
    throw new Error('Invalid SONAR_POLL_TIMEOUT_MS');
  }
  return timeout;
}

export function resolveSonarPolling(options?: Pick<SonarPrPollOptions, 'timeoutMs' | 'pollIntervalMs'>) {
  const timeoutMs = resolveSonarPollTimeout(options?.timeoutMs);
  const pollIntervalMs = options?.pollIntervalMs ?? 5000;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 60_000) throw new Error('Invalid SonarQube PR poll options');
  return { timeoutMs, pollIntervalMs };
}

import { shiftEvents } from '../runs/shift-logger.js';

export async function pollSonarPullRequestGate(options: SonarPrPollOptions): Promise<SonarPrGateSnapshot> {
  const snapshot = await pollGate(options);
  await shiftEvents.getStore()?.('SONAR_POLL', { status: snapshot.status, head: snapshot.analyzedHeadSha });
  return snapshot;
}

async function pollGate(options: SonarPrPollOptions): Promise<SonarPrGateSnapshot> {
  const { timeoutMs, pollIntervalMs } = resolveSonarPolling(options);
  const { client, projectKey, pullRequest, expectedHeadSha,
    now = () => performance.now(), sleep = (ms, signal) => delay(ms, undefined, { signal }) } = options;
  if (!projectKey.trim() || !/^[1-9][0-9]{0,15}$/.test(pullRequest) || !/^[a-f0-9]{40}$/.test(expectedHeadSha)) {
    throw new Error('Invalid SonarQube PR poll options');
  }
  const candidate = candidateBudget.getStore();
  candidate?.checkpoint();
  const signal = combineSignals(AbortSignal.timeout(timeoutMs), candidate?.signal)!;
  let retried = false;
  const read = async <T>(operation: () => Promise<T>): Promise<T> => {
    try { return await bounded(signal, operation); }
    catch (error) {
      if (!(error instanceof TransientRemoteRead) || retried || deadline - now() <= error.retryAfterMs || signal.aborted) throw error;
      retried = true;
      await bounded(signal, () => sleep(error.retryAfterMs, signal));
      return bounded(signal, operation);
    }
  };
  const deadline = now() + timeoutMs;
  let analyzedHeadSha: string | null = null;
  const timeout = (): SonarPrGateSnapshot => ({ status: 'TIMEOUT', analyzedHeadSha, matchesExpectedHead: false, conditions: [], issues: [] });
  try {
    for (let poll = 0; poll < Math.ceil(timeoutMs / pollIntervalMs) && now() < deadline; poll++) {
      const current = await read(() => client.getPullRequestAnalysis({ projectKey, pullRequest, signal }));
      if (current?.pullRequestKey === pullRequest && current.commitSha && /^[a-f0-9]{40}$/.test(current.commitSha)) analyzedHeadSha = current.commitSha;
      if (current?.pullRequestKey === pullRequest && current.commitSha === expectedHeadSha && current.qualityGateStatus !== 'NONE') {
        const snapshot = await read(() => exactSnapshot(options, signal, current));
        if (snapshot && now() < deadline && !signal.aborted) return snapshot;
      }
      const remaining = deadline - now();
      if (remaining > 0) await bounded(signal, () => sleep(Math.min(pollIntervalMs, remaining), signal));
    }
  } catch {
    candidate?.checkpoint();
    if (!signal.aborted && now() < deadline) throw new Error('SonarQube PR evidence unavailable');
  }
  return timeout();
}
