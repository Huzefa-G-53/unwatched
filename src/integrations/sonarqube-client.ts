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

function gate(raw: unknown): SonarGateStatus {
  const { status } = fields(fields(raw).projectStatus);
  if (status === 'OK' || status === 'WARN' || status === 'ERROR' || status === 'NONE') return status;
  return malformed();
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

function requestJson(base: URL, token: string | undefined, fetchImpl: typeof fetch) {
  return async (endpoint: string, params = new URLSearchParams()): Promise<unknown> => {
    const url = new URL(endpoint.slice(1), base);
    url.search = params.toString();
    const headers = new Headers({ Accept: 'application/json' });
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      if (token) headers.set('Authorization', `Bearer ${token}`);
      response = await fetchImpl(url, { headers, signal, redirect: 'error' });
    } catch (error) {
      throw requestError(signal, error);
    }
    if (response.status === 401 || response.status === 403) throw new Error('SonarQube authentication or authorization failed');
    if (!response.ok) throw new Error(`SonarQube request failed (HTTP ${response.status})`);
    try {
      return await response.json() as unknown;
    } catch (error) {
      if (signal.aborted || !(error instanceof SyntaxError)) throw requestError(signal, error);
      return malformed();
    }
  };
}

const clientTokens = new WeakMap<object, string>();

export function redactSonarQubeCredential(client: object | undefined, text: string): string {
  const token = client && clientTokens.get(client);
  return token ? text.replaceAll(token, '[REDACTED]') : text;
}

export function createSonarQubeClient({ token, organization, baseUrl = 'https://sonarcloud.io', fetchImpl = fetch }: SonarQubeClientOptions) {
  const get = requestJson(validateBaseUrl(baseUrl, token), token, fetchImpl);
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
        const payload = fields(await get('/api/issues/search', params));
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
