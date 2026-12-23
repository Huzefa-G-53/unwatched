import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeHtml as h, redactCredentials, safePrLink } from '../src/reports/report-safety.js';
import { reportStyle } from '../src/reports/report-style.js';

export interface DashboardOptions {
  rootDir: string;
  runsDir?: string;
}

interface RepoSummary {
  id: string;
  name: string;
  baseBranch: string;
  maxOpenPrs: number | null;
  sonarProjectKey: string | null;
  repoUrl?: string;
}

interface QueueSummary {
  packageName: string;
  currentVersion: string;
  targetVersion: string;
  status: string;
  outcome: string | null;
  prUrl?: string;
  prNumber?: number;
}

interface ShiftSummary {
  runId: string;
  kind: 'overnight' | 'pass';
  status: string;
  mode: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  passesCount: number;
  counts: Record<string, number>;
  queue: QueueSummary[];
}

interface ReportSummary {
  runId: string;
  startedAt: string | null;
  endedAt: string | null;
  runStatus: string;
  readyPrs: number;
  regressions: number;
  deferred: number;
  failed: number;
  hasHtml: boolean;
  hasJson: boolean;
}

interface DashboardSnapshot {
  generatedAt: string;
  repos: RepoSummary[];
  latestShift: ShiftSummary | null;
  reports: ReportSummary[];
  recentLog: string[];
}

const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/i;
const MAX_JSON_BYTES = 2_000_000;
const MAX_LOG_BYTES = 256_000;
const MAX_LOG_LINES = 60;
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
} as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function asText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? redactCredentials(value.trim()).slice(0, 240) : null;
}

function asCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

async function readSafeFile(baseDir: string, ...parts: string[]): Promise<string | undefined> {
  try {
    const root = await realpath(baseDir);
    const target = join(root, ...parts);
    const rel = relative(root, target);
    if (!rel || rel.startsWith('..') || relative(target, await realpath(target))) return undefined;
    const entry = await lstat(target);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > MAX_JSON_BYTES) return undefined;
    return await readFile(target, 'utf8');
  } catch {
    return undefined;
  }
}

async function readSafeJson(baseDir: string, ...parts: string[]): Promise<unknown> {
  const raw = await readSafeFile(baseDir, ...parts);
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

async function loadRepos(rootDir: string): Promise<RepoSummary[]> {
  const parsed = await readSafeJson(rootDir, 'repos.json');
  if (!Array.isArray(parsed)) return [];
  const rows: RepoSummary[] = [];
  for (const item of parsed.slice(0, 50)) {
    const row = asRecord(item);
    const id = asText(row?.id);
    if (!row || !id) continue;
    const url = typeof row.repoUrl === 'string' ? safePrLink(row.repoUrl) : undefined;
    rows.push({
      id,
      name: asText(row.name) ?? id,
      baseBranch: asText(row.baseBranch) ?? 'main',
      maxOpenPrs: asCount(row.maxOpenPrs),
      sonarProjectKey: asText(row.sonarProjectKey),
      ...(url ? { repoUrl: url } : {}),
    });
  }
  return rows;
}

function summarizeQueue(rawQueue: unknown): { queue: QueueSummary[]; counts: Record<string, number> } {
  const counts: Record<string, number> = { PENDING: 0, IN_PROGRESS: 0, COMPLETED: 0, FAILED: 0, SKIPPED_WIP: 0 };
  if (!Array.isArray(rawQueue)) return { queue: [], counts };
  const queue: QueueSummary[] = [];
  for (const item of rawQueue.slice(0, 200)) {
    const row = asRecord(item);
    const candidate = asRecord(row?.candidate);
    const status = asText(row?.status) ?? 'UNKNOWN';
    counts[status] = (counts[status] ?? 0) + 1;
    const pkg = asText(candidate?.packageName);
    if (!row || !candidate || !pkg) continue;
    const report = asRecord(row.report);
    const rawPr = typeof report?.prUrl === 'string' ? safePrLink(report.prUrl) : undefined;
    const prNumber = asCount(row.pullNumber);
    queue.push({
      packageName: pkg,
      currentVersion: asText(candidate.currentVersion) ?? '?',
      targetVersion: asText(candidate.targetVersion) ?? '?',
      status,
      outcome: asText(row.outcome),
      ...(rawPr ? { prUrl: rawPr } : {}),
      ...(prNumber !== null ? { prNumber } : {}),
    });
  }
  return { queue, counts };
}

function parsePassSummary(runId: string, raw: unknown): ShiftSummary | null {
  const row = asRecord(raw);
  if (!row) return null;
  const { queue, counts } = summarizeQueue(row.queue);
  return {
    runId,
    kind: 'pass',
    status: asText(row.status) ?? 'UNKNOWN',
    mode: asText(row.mode),
    startedAt: asText(row.startedAt),
    updatedAt: asText(row.updatedAt) ?? asText(row.endedAt),
    passesCount: asCount(row.totalPasses) ?? 1,
    counts,
    queue,
  };
}

async function parseOvernightSummary(runsDir: string, runId: string, raw: unknown): Promise<ShiftSummary | null> {
  const row = asRecord(raw);
  if (!row) return null;
  const passes = Array.isArray(row.passes)
    ? row.passes.filter((value): value is string => typeof value === 'string' && RUN_ID_PATTERN.test(value))
    : [];
  const latestPassId = passes.at(-1);
  const latestPass = latestPassId ? parsePassSummary(latestPassId, await readSafeJson(runsDir, latestPassId, 'shift.json')) : null;
  const stop = asText(row.stop);
  const policy = asRecord(row.policy);
  return {
    runId,
    kind: 'overnight',
    status: stop ?? latestPass?.status ?? 'RUNNING',
    mode: policy?.localOnly === true ? 'local-only' : policy?.localOnly === false ? 'publish' : latestPass?.mode ?? null,
    startedAt: asText(row.startedAt),
    updatedAt: asText(row.updatedAt),
    passesCount: passes.length,
    counts: latestPass?.counts ?? { PENDING: 0, IN_PROGRESS: 0, COMPLETED: 0, FAILED: 0, SKIPPED_WIP: 0 },
    queue: latestPass?.queue ?? [],
  };
}

async function loadReportSummary(runsDir: string, runId: string): Promise<ReportSummary | null> {
  const hasHtml = (await readSafeFile(runsDir, runId, 'morning-report.html')) !== undefined;
  const rawJson = await readSafeJson(runsDir, runId, 'morning-report.json');
  const hasJson = rawJson !== undefined;
  if (!hasHtml && !hasJson) return null;
  const row = asRecord(rawJson);
  const upgrades = Array.isArray(row?.upgrades) ? row.upgrades.map(asRecord).filter((entry): entry is Record<string, unknown> => Boolean(entry)) : [];
  const readyPrs = upgrades.filter(entry => entry.status === 'PROMOTED_READY').length;
  const regressions = upgrades.filter(entry => {
    const stage = asRecord(entry.stageSummary);
    return stage?.rawUpgrade === 'BEHAVIORAL_REGRESSION';
  }).length;
  const deferred = upgrades.filter(entry => entry.status === 'DEFERRED' || entry.status === 'DEFERRED_UNEXPLAINED_OUTPUT').length;
  const failed = upgrades.filter(entry =>
    typeof entry.status === 'string' && ['INSTALL_FAIL', 'REPAIR_FAILED', 'CHEAT_ABORT', 'ANALYST_FAILED', 'REPAIR_QUARANTINED', 'BASELINE_FAIL', 'BASELINE_PREPARATION_FAILED', 'RECOVERY_REQUIRED', 'LIFECYCLE_FAILED'].includes(entry.status),
  ).length;
  return {
    runId,
    startedAt: asText(row?.startedAt),
    endedAt: asText(row?.endedAt),
    runStatus: asText(row?.runStatus) ?? (hasHtml ? 'REPORT_READY' : 'UNKNOWN'),
    readyPrs,
    regressions,
    deferred,
    failed,
    hasHtml,
    hasJson,
  };
}

async function loadRecentLog(runsDir: string): Promise<string[]> {
  try {
    const root = await realpath(runsDir);
    const target = join(root, 'night-shift.log');
    if (relative(target, await realpath(target))) return [];
    const entry = await lstat(target);
    if (!entry.isFile() || entry.isSymbolicLink()) return [];
    const raw = await readFile(target, 'utf8');
    const tail = raw.length > MAX_LOG_BYTES ? raw.slice(-MAX_LOG_BYTES) : raw;
    return tail
      .replaceAll('\r\n', '\n')
      .split('\n')
      .filter(Boolean)
      .slice(-MAX_LOG_LINES)
      .map(line => redactCredentials(line).slice(0, 400));
  } catch {
    return [];
  }
}

function newestFirst(a: { updatedAt?: string | null; endedAt?: string | null; startedAt?: string | null },
  b: { updatedAt?: string | null; endedAt?: string | null; startedAt?: string | null }): number {
  const stamp = (row: typeof a) => Date.parse(row.updatedAt ?? row.endedAt ?? row.startedAt ?? '') || 0;
  return stamp(b) - stamp(a);
}

export async function collectDashboardSnapshot({ rootDir, runsDir }: DashboardOptions): Promise<DashboardSnapshot> {
  const resolvedRuns = runsDir ?? join(rootDir, 'runs');
  const repos = await loadRepos(rootDir);
  const shifts: ShiftSummary[] = [];
  const reports: ReportSummary[] = [];
  const entries = await readdir(resolvedRuns, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID_PATTERN.test(entry.name)) continue;
    const runId = entry.name;
    const overnight = await parseOvernightSummary(resolvedRuns, runId, await readSafeJson(resolvedRuns, runId, 'overnight.json'));
    if (overnight) shifts.push(overnight);
    else {
      const pass = parsePassSummary(runId, await readSafeJson(resolvedRuns, runId, 'shift.json'));
      if (pass) shifts.push(pass);
    }
    const report = await loadReportSummary(resolvedRuns, runId);
    if (report) reports.push(report);
  }
  shifts.sort(newestFirst);
  reports.sort(newestFirst);
  const recentLog = await loadRecentLog(resolvedRuns);
  return { generatedAt: new Date().toISOString(), repos, latestShift: shifts[0] ?? null, reports, recentLog };
}

function renderDashboardHtml(snapshot: DashboardSnapshot): string {
  const shift = snapshot.latestShift;
  const activeBadge = shift?.status === 'RUNNING' ? 'Shift running (read-only view)' : shift ? `Latest: ${shift.status}` : 'No runs recorded yet';
  const refreshTag = shift?.status === 'RUNNING' ? '<meta http-equiv="refresh" content="10">' : '';
  const reposHtml = snapshot.repos.length
    ? `<div class="table-wrap"><table><thead><tr><th>ID</th><th>Name</th><th>Base</th><th>Max open PRs</th><th>SonarQube key</th></tr></thead><tbody>${snapshot.repos.map(repo => {
      const name = repo.repoUrl ? `<a href="${h(repo.repoUrl)}" rel="noreferrer">${h(repo.name)}</a>` : h(repo.name);
      return `<tr><th scope="row"><code>${h(repo.id)}</code></th><td>${name}</td><td><code>${h(repo.baseBranch)}</code></td><td class="num">${h(repo.maxOpenPrs ?? '-')}</td><td><code>${h(repo.sonarProjectKey ?? '-')}</code></td></tr>`;
    }).join('')}</tbody></table></div>`
    : '<p class="muted">No repositories found in repos.json.</p>';

  const shiftHtml = shift
    ? `<dl class="metrics">
        <div><dt>Status</dt><dd>${h(shift.status)}</dd></div>
        <div><dt>Completed</dt><dd>${h(shift.counts.COMPLETED ?? 0)}</dd></div>
        <div><dt>Failed / Quarantined</dt><dd>${h(shift.counts.FAILED ?? 0)}</dd></div>
        <div><dt>In progress</dt><dd>${h(shift.counts.IN_PROGRESS ?? 0)}</dd></div>
        <div><dt>Pending</dt><dd>${h(shift.counts.PENDING ?? 0)}</dd></div>
      </dl>
      <p class="meta">Run <code>${h(shift.runId)}</code> · ${h(shift.kind)} · mode: ${h(shift.mode ?? 'unknown')} · passes: ${h(shift.passesCount)} · updated: ${h(shift.updatedAt ?? 'unknown')}</p>
      ${shift.queue.length
        ? `<div class="table-wrap"><table><thead><tr><th>Package</th><th>Upgrade</th><th>Status</th><th>Outcome</th><th>PR</th></tr></thead><tbody>${shift.queue.map(item => {
          const pr = item.prUrl ? `<a href="${h(item.prUrl)}" rel="noreferrer">${h(item.prNumber ? `#${item.prNumber}` : 'PR')}</a>` : '-';
          return `<tr><th scope="row"><code>${h(item.packageName)}</code></th><td><code>${h(item.currentVersion)} → ${h(item.targetVersion)}</code></td><td>${h(item.status)}</td><td>${h(item.outcome ?? '-')}</td><td>${pr}</td></tr>`;
        }).join('')}</tbody></table></div>`
        : '<p class="muted">No queued packages recorded on the latest pass.</p>'}`
    : '<p class="muted">No shift records found under runs/.</p>';

  const reportsHtml = snapshot.reports.length
    ? `<div class="table-wrap"><table><thead><tr><th>Run ID</th><th>Status</th><th>Ready PRs</th><th>Regressions</th><th>Deferred</th><th>Failed</th><th>Report</th></tr></thead><tbody>${snapshot.reports.map(report => {
      const links = [
        report.hasHtml ? `<a href="/reports/${h(report.runId)}">HTML</a>` : '',
        report.hasJson ? `<a href="/reports/${h(report.runId)}/json">JSON</a>` : '',
      ].filter(Boolean).join(' · ');
      return `<tr><th scope="row"><code>${h(report.runId)}</code></th><td>${h(report.runStatus)}</td><td class="num">${h(report.readyPrs)}</td><td class="num">${h(report.regressions)}</td><td class="num">${h(report.deferred)}</td><td class="num">${h(report.failed)}</td><td>${links || '-'}</td></tr>`;
    }).join('')}</tbody></table></div>`
    : '<p class="muted">No Morning Reports found yet.</p>';

  const logHtml = snapshot.recentLog.length
    ? `<ul class="log">${snapshot.recentLog.map(line => `<li><code>${h(line)}</code></li>`).join('')}</ul>`
    : '<p class="muted">No shift log lines found in runs/night-shift.log.</p>';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
${refreshTag}
<title>NightShift · Local Shift Monitor</title>
<style>${reportStyle}
.log{list-style:none;padding:.75rem;margin:.75rem 0;background:var(--surface);border:1px solid var(--line);max-height:24rem;overflow:auto;font-size:.82rem}
.log li{padding:.18rem 0;border-bottom:1px dashed var(--line)}
.log li:last-child{border-bottom:none}
</style>
</head>
<body>
<main>
<header>
  <p class="eyebrow">NightShift · Localhost Read-Only Monitor</p>
  <h1>Shift Dashboard</h1>
  <p class="brief">Inspect configured repositories, follow the active shift log, and open persisted Morning Reports. Start or resume shifts from the CLI.</p>
  <p class="meta"><span class="badge">${h(activeBadge)}</span> · Updated ${h(snapshot.generatedAt)} · <a href="/" style="color:inherit">Refresh</a> · <a href="/api/status" style="color:inherit">Status JSON</a></p>
</header>
<nav aria-label="Sections">
  <a href="#repos">Repositories</a>
  <a href="#shift">Latest shift</a>
  <a href="#reports">Morning Reports</a>
  <a href="#log">Shift log</a>
</nav>
<section id="repos"><h2>Configured repositories</h2>${reposHtml}</section>
<section id="shift"><h2>Latest shift</h2>${shiftHtml}</section>
<section id="reports"><h2>Morning Reports</h2>${reportsHtml}</section>
<section id="log"><h2>Recent shift log</h2>${logHtml}</section>
<p class="foot meta">Read-only view bound to 127.0.0.1. Never reads .env or spawns shift processes.</p>
</main>
</body>
</html>`;
}

function send(res: ServerResponse, status: number, contentType: string, body: string, headOnly: boolean): void {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  res.end(headOnly ? undefined : body);
}

async function findReportFile(runsDir: string, requestedRunId: string, wantsJson: boolean): Promise<string | undefined> {
  const filename = wantsJson ? 'morning-report.json' : 'morning-report.html';
  const entries = await readdir(runsDir, { withFileTypes: true }).catch(() => []);
  const allowlist = new Map<string, string>();
  for (const entry of entries) {
    if (entry.isDirectory() && RUN_ID_PATTERN.test(entry.name)) {
      allowlist.set(entry.name, entry.name);
    }
  }
  const verifiedRunId = allowlist.get(requestedRunId);
  if (!verifiedRunId) return undefined;
  return readSafeFile(runsDir, verifiedRunId, filename);
}

async function handleRequest(options: DashboardOptions, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const headOnly = req.method === 'HEAD';
  if (req.method !== 'GET' && !headOnly) {
    send(res, 405, 'text/plain; charset=utf-8', 'Method Not Allowed', headOnly);
    return;
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const runsDir = options.runsDir ?? join(options.rootDir, 'runs');
  if (url.pathname === '/') {
    const snapshot = await collectDashboardSnapshot(options);
    send(res, 200, 'text/html; charset=utf-8', renderDashboardHtml(snapshot), headOnly);
    return;
  }
  if (url.pathname === '/api/status') {
    const snapshot = await collectDashboardSnapshot(options);
    send(res, 200, 'application/json; charset=utf-8', JSON.stringify(snapshot, null, 2), headOnly);
    return;
  }
  const match = /^\/reports\/([^/]+)(\/json)?$/.exec(url.pathname);
  if (match?.[1] && RUN_ID_PATTERN.test(match[1])) {
    const wantsJson = match[2] === '/json';
    const content = await findReportFile(runsDir, match[1], wantsJson);
    if (content === undefined) {
      send(res, 404, 'text/plain; charset=utf-8', 'Report not found', headOnly);
      return;
    }
    const safeBody = wantsJson ? redactCredentials(content) : content;
    send(res, 200, wantsJson ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8', safeBody, headOnly);
    return;
  }
  send(res, 404, 'text/plain; charset=utf-8', 'Not Found', headOnly);
}

export function createDashboardServer(options: DashboardOptions): Server {
  return createServer((req, res) => {
    void handleRequest(options, req, res).catch(() => {
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', 'Internal Server Error', false);
      else res.end();
    });
  });
}

function parsePort(value: string | undefined): number {
  if (value === undefined) return 4173;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('Port must be an integer from 1 to 65535');
  }
  return parsed;
}

function parseArgs(argv: readonly string[]) {
  let port = parsePort(process.env.NIGHTSHIFT_DASHBOARD_PORT);
  let rootDir = process.cwd();
  let runsDir: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--port' && next) { port = parsePort(next); i += 1; }
    else if (arg === '--root' && next) { rootDir = resolve(next); i += 1; }
    else if (arg === '--runs' && next) { runsDir = resolve(next); i += 1; }
    else throw new Error(`Unknown or incomplete flag: ${arg}`);
  }
  return { port, rootDir, ...(runsDir ? { runsDir } : {}) };
}

const isEntrypoint = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isEntrypoint) {
  const { port, rootDir, runsDir } = parseArgs(process.argv.slice(2));
  const server = createDashboardServer({ rootDir, ...(runsDir ? { runsDir } : {}) });
  server.listen(port, '127.0.0.1', () => {
    process.stdout.write(`NightShift read-only dashboard listening at http://127.0.0.1:${port}\n`);
  });
}
