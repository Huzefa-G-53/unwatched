import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { credentialRedactor } from '../agents/analyst-safety.js';
import { redactSonarQubeCredential } from './sonarqube-client.js';
import type { createSonarQubeClient, SonarGateCondition, SonarIssue, SonarPullRequestAnalysis } from './sonarqube-client.js';

export type SonarPrClient = Pick<ReturnType<typeof createSonarQubeClient>, 'getPullRequestAnalysis' | 'getQualityGateDetails' | 'getProjectIssues'>;
export interface SonarPrGateSnapshot {
  status: 'OK' | 'ERROR' | 'NONE' | 'TIMEOUT';
  analyzedHeadSha: string | null;
  matchesExpectedHead: boolean;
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

async function bounded<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let listener: Disposable | undefined;
  try {
    return await Promise.race([operation(), new Promise<never>((_, reject) => {
      listener = addAbortListener(signal, () => reject(new Error('SonarQube polling deadline expired')));
    })]);
  } finally { listener?.[Symbol.dispose](); }
}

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
  return {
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

export async function pollSonarPullRequestGate(options: SonarPrPollOptions): Promise<SonarPrGateSnapshot> {
  const { client, projectKey, pullRequest, expectedHeadSha, timeoutMs = 180_000, pollIntervalMs = 5000,
    now = () => performance.now(), sleep = (ms, signal) => delay(ms, undefined, { signal }) } = options;
  if (!projectKey.trim() || !/^[1-9][0-9]{0,15}$/.test(pullRequest) || !/^[a-f0-9]{40}$/.test(expectedHeadSha)
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_800_000
    || !Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 1 || pollIntervalMs > 60_000) throw new Error('Invalid SonarQube PR poll options');
  const signal = AbortSignal.timeout(timeoutMs);
  const deadline = now() + timeoutMs;
  let analyzedHeadSha: string | null = null;
  const timeout = (): SonarPrGateSnapshot => ({ status: 'TIMEOUT', analyzedHeadSha, matchesExpectedHead: false, conditions: [], issues: [] });
  try {
    for (let poll = 0; poll < Math.ceil(timeoutMs / pollIntervalMs) && now() < deadline; poll++) {
      const current = await bounded(signal, () => client.getPullRequestAnalysis({ projectKey, pullRequest, signal }));
      if (current?.pullRequestKey === pullRequest && current.commitSha && /^[a-f0-9]{40}$/.test(current.commitSha)) analyzedHeadSha = current.commitSha;
      if (current?.pullRequestKey === pullRequest && current.commitSha === expectedHeadSha) {
        const snapshot = await exactSnapshot(options, signal, current);
        if (snapshot && now() < deadline && !signal.aborted) return snapshot;
      }
      const remaining = deadline - now();
      if (remaining > 0) await bounded(signal, () => sleep(Math.min(pollIntervalMs, remaining), signal));
    }
  } catch {
    if (!signal.aborted && now() < deadline) throw new Error('SonarQube PR evidence unavailable');
  }
  return timeout();
}
