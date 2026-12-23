import { requireSafeTls } from '../config/tls-policy.js';
import { readBoundedJson } from './bounded-json.js';

export interface SonarQubeClientOptions {
  token?: string;
  organization?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

interface SonarTarget {
  branch?: string;
  pullRequest?: string;
}

interface SonarIssueOptions extends SonarTarget {
  filePaths?: string[];
  maxItems?: number;
  signal?: AbortSignal;
}

interface SonarMeasureOptions {
  branch?: string;
  metrics?: string[];
}

export type SonarGateStatus = 'OK' | 'WARN' | 'ERROR' | 'NONE';

export interface SonarIssue {
  key: string;
  component: string;
  rule: string;
  message: string;
  severity: string | undefined;
  line: number | undefined;
}

export interface SonarMeasure {
  metric: string;
  value: string | undefined;
  periodValue: string | undefined;
}

const DEFAULT_METRICS = ['bugs', 'vulnerabilities', 'code_smells', 'coverage', 'duplicated_lines_density'];
const MAX_PAGE_SIZE = 500;
const MAX_ISSUES = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;

function malformed(): never {
  throw new Error('SonarQube returned a malformed response');
}

function fields(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return malformed();
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : malformed();
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : malformed();
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : malformed();
}

function issue(raw: unknown): SonarIssue {
  const { key, component, rule, message, severity, line } = fields(raw);
  return {
    key: text(key), component: text(component), rule: text(rule), message: text(message),
    severity: severity === undefined ? undefined : text(severity),
    line: line === undefined ? undefined : count(line),
  };
}

function measure(raw: unknown): SonarMeasure {
  const { metric, value, period } = fields(raw);
  return {
    metric: text(metric), value: value === undefined ? undefined : text(value),
    periodValue: period === undefined ? undefined : text(fields(period).value),
  };
}

export interface SonarGateCondition {
  status: SonarGateStatus;
  metricKey: string;
  comparator?: string;
  errorThreshold?: string;
  actualValue?: string;
}

interface PrTarget { projectKey: string; pullRequest: string; signal?: AbortSignal }
export interface SonarPullRequestAnalysis {
  pullRequestKey: string;
  branch: string;
  commitSha: string | null;
  analysisDate: string;
  qualityGateStatus: SonarGateStatus;
}

function gateStatus(status: unknown): SonarGateStatus {
  if (status === 'OK' || status === 'WARN' || status === 'ERROR' || status === 'NONE') return status;
  return malformed();
}

function gate(raw: unknown): SonarGateStatus {
  return gateStatus(fields(fields(raw).projectStatus).status);
}

function gateCondition(raw: unknown): SonarGateCondition {
  const { status, metricKey, comparator, errorThreshold, actualValue } = fields(raw);
  return { status: gateStatus(status), metricKey: text(metricKey),
    ...(comparator === undefined ? {} : { comparator: text(comparator) }),
    ...(errorThreshold === undefined ? {} : { errorThreshold: text(errorThreshold) }),
    ...(actualValue === undefined ? {} : { actualValue: text(actualValue) }) };
}

function parseCommitSha(commit: unknown, commitSha: unknown): string | null {
  const nestedRecord = commit == null ? undefined : fields(commit);
  const nested = nestedRecord?.sha == null ? null : text(nestedRecord.sha);
  const direct = commitSha == null ? null : text(commitSha);
  if (nested !== null && direct !== null && nested !== direct) return malformed();
  const sha = direct ?? nested;
  if (sha !== null && !/^[a-f0-9]{40}$/.test(sha)) return malformed();
  return sha;
}

function parseAnalysis(raw: Record<string, unknown>): SonarPullRequestAnalysis | null {
  const { key, branch, commit, commitSha, analysisDate, status, qualityGateStatus } = raw;
  const pullRequestKey = text(key);
  const branchName = text(branch);
  const sha = parseCommitSha(commit, commitSha);
  const statusRecord = status == null ? undefined : fields(status);
  const rawGate = qualityGateStatus ?? statusRecord?.qualityGateStatus;
  const resolvedGate = rawGate == null ? null : gateStatus(rawGate);
  if (analysisDate == null) return null;
  const date = text(analysisDate);
  if (!Number.isFinite(Date.parse(date))) return malformed();
  if (resolvedGate === null) return null;
  return { pullRequestKey, branch: branchName, commitSha: sha, analysisDate: date, qualityGateStatus: resolvedGate };
}

function targetParams({ branch, pullRequest }: SonarTarget): URLSearchParams {
  if (branch !== undefined && pullRequest !== undefined) throw new Error('Choose a SonarQube branch or pull request, not both');
  const params = new URLSearchParams();
  if (branch !== undefined) params.set('branch', branch);
  if (pullRequest !== undefined) params.set('pullRequest', pullRequest);
  return params;
}

function validateBaseUrl(value: string, token: string | undefined): URL {
  const base = URL.parse(value);
  if (!base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    throw new Error('Expected a SonarQube HTTP(S) URL without embedded credentials');
  }
  if (token && base.protocol !== 'https:') throw new Error('SonarQube bearer authentication requires HTTPS');
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  return base;
}

function requestError(signal: AbortSignal, error: unknown): Error {
  const name = error instanceof Error ? error.name : undefined;
  return new Error(signal.aborted || name === 'TimeoutError' || name === 'AbortError'
    ? 'SonarQube request timed out' : 'SonarQube request failed');
}

export class SonarResourceUnavailable extends Error {}

import { remoteReadAttempt, retryRead, TransientRemoteRead, transientHttpRead, transientTransport } from './remote-read.js';

function requestJson(base: URL, token: string | undefined, fetchImpl: typeof fetch) {
  return async (endpoint: string, params = new URLSearchParams(), parent?: AbortSignal): Promise<unknown> => {
    requireSafeTls();
    const url = new URL(endpoint.slice(1), base);
    url.search = params.toString();
    const headers = new Headers({ Accept: 'application/json' });
    const attempt = () => remoteReadAttempt(async signal => {
      let response: Response;
      try {
        if (token) headers.set('Authorization', `Bearer ${token}`);
        response = await fetchImpl(url, { headers, signal, redirect: 'error' });
      } catch (error) {
        const safe = requestError(signal, error);
        if (transientTransport(error)) throw new TransientRemoteRead(safe.message);
        throw safe;
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 401 || response.status === 403) throw new Error('SonarQube authentication or authorization failed');
        if (response.status === 404) throw new SonarResourceUnavailable('SonarQube request failed (HTTP 404)');
        const message = `SonarQube request failed (HTTP ${response.status})`;
        throw transientHttpRead(response, message) ?? new Error(message);
      }
      try { return await readBoundedJson(response); }
      catch (error) {
        if (transientTransport(error)) throw new TransientRemoteRead(requestError(signal, error).message);
        if (signal.aborted || !(error instanceof SyntaxError)) throw requestError(signal, error);
        return malformed();
      }
    }, REQUEST_TIMEOUT_MS, 'SonarQube request timed out', parent);
    // PR polling owns its retry budget; do not multiply it at the transport layer.
    return parent ? attempt() : retryRead(attempt);
  };
}

const clientTokens = new WeakMap<object, string>();

export function redactSonarQubeCredential(client: object | undefined, text: string): string {
  const token = client && clientTokens.get(client);
  return token ? text.replaceAll(token, '[REDACTED]') : text;
}

export function createSonarQubeClient({ token, organization, baseUrl = 'https://sonarcloud.io', fetchImpl = fetch }: SonarQubeClientOptions) {
  const base = validateBaseUrl(baseUrl, token);
  const get = requestJson(base, token, fetchImpl);
  const client = {
    async validateAuth(): Promise<{ valid: boolean }> {
      const { valid } = fields(await get('/api/authentication/validate'));
      if (typeof valid !== 'boolean') return malformed();
      return { valid };
    },
    async getQualityGateStatus(projectKey: string, target: SonarTarget = {}): Promise<{ status: SonarGateStatus }> {
      const params = targetParams(target);
      params.set('projectKey', projectKey);
      return { status: gate(await get('/api/qualitygates/project_status', params)) };
    },
    async getQualityGateDetails({ projectKey, pullRequest, signal }: PrTarget): Promise<{ status: SonarGateStatus; conditions: SonarGateCondition[] }> {
      if (base.protocol !== 'https:') throw new Error('SonarQube PR requests require HTTPS');
      const params = new URLSearchParams({ projectKey, pullRequest });
      const { projectStatus } = fields(await get('/api/qualitygates/project_status', params, signal));
      const { status, conditions } = fields(projectStatus);
      return { status: gateStatus(status), conditions: array(conditions).map(gateCondition) };
    },
    async getPullRequestAnalysis({ projectKey, pullRequest, signal }: PrTarget): Promise<SonarPullRequestAnalysis | null> {
      if (base.protocol !== 'https:') throw new Error('SonarQube PR requests require HTTPS');
      const payload = fields(await get('/api/project_pull_requests/list', new URLSearchParams({ project: projectKey }), signal));
      const matches = array(payload.pullRequests).map(fields).filter(({ key }) => text(key) === pullRequest);
      if (matches.length > 1) return malformed();
      return matches[0] ? parseAnalysis(matches[0]) : null;
    },
    async getProjectMeasures(projectKey: string, { branch, metrics = DEFAULT_METRICS }: SonarMeasureOptions = {}): Promise<SonarMeasure[]> {
      const params = targetParams(branch === undefined ? {} : { branch });
      params.set('component', projectKey);
      params.set('metricKeys', metrics.join(','));
      const { component } = fields(await get('/api/measures/component', params));
      return array(fields(component).measures).map(measure);
    },
    async getProjectIssues(projectKey: string, options: SonarIssueOptions = {}): Promise<SonarIssue[]> {
      const { filePaths, maxItems = 100 } = options;
      const params = targetParams(options);
      if (!Number.isSafeInteger(maxItems) || maxItems < 0 || maxItems > MAX_ISSUES) {
        throw new Error('SonarQube maxItems must be an integer from 0 to 10000');
      }
      const components = filePaths?.length ? filePaths.map((path) => `${projectKey}:${path}`) : [projectKey];
      params.set('componentKeys', components.join(','));
      params.set('resolved', 'false');
      if (organization) params.set('organization', organization);
      params.set('ps', String(Math.min(maxItems, MAX_PAGE_SIZE)));
      const issues: SonarIssue[] = [];
      for (let page = 1; issues.length < maxItems; page += 1) {
        params.set('p', String(page));
        const payload = fields(await get('/api/issues/search', params, options.signal));
        const total = count(fields(payload.paging).total);
        const batch = array(payload.issues);
        issues.push(...batch.slice(0, maxItems - issues.length).map(issue));
        if (batch.length === 0 || issues.length >= total) break;
      }
      return issues;
    },
  };
  if (token) clientTokens.set(client, token);
  return client;
}
