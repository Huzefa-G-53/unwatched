import { escapeHtml as h, safePrLink } from './report-safety.js';
import { utcClock } from './report-timeline.js';
import type { ShiftTimelineEvent, UpgradeReportEntry } from './report-types.js';
import { behavior, unavailable } from './report-evidence.js';
import { reportStyle } from './report-style.js';
import { entryStatus, entryTitle, gateLabel, issueLines, metricRows, nextAction, proofLines, queueAction,
  recoveryLines, seenLine, shiftLines, sonarHistory, stageLines, type PreparedReport } from './report-view.js';

function list(lines: readonly string[]): string {
  return `<ul>${lines.map(line => `<li>${h(line)}</li>`).join('')}</ul>`;
}

function pr(entry: UpgradeReportEntry): string {
  const url = safePrLink(entry.prUrl);
  const label = entry.prNumber === undefined ? 'Open PR' : `PR #${entry.prNumber}`;
  if (url) return `<a href="${h(url)}" rel="noreferrer">${h(label)}</a>`;
  return entry.prNumber === undefined ? '' : `<span>${h(label)} · link unavailable</span>`;
}

function gate(entry: UpgradeReportEntry): string {
  const sha = entry.sonarGate.analyzedHeadSha;
  const analyzed = sha ? ` · analyzed <code title="${h(sha)}">${h(sha.slice(0, 12))}</code>` : '';
  return `<p><span class="gate">SonarQube Gate: ${h(gateLabel(entry))}${analyzed}</span></p>
  <p class="commit muted">PR head: <code>${h(entry.headSha ?? 'not recorded')}</code>${sha ? ` · analyzed: <code>${h(sha)}</code>` : ''}</p>`;
}

function engineeringLines(entry: UpgradeReportEntry): string[] {
  const proof = entry.engineeringDiagnostics;
  if (!proof) return [];
  const label = (value: string) => value.toLowerCase().replaceAll('_', ' ');
  return [
    ...(proof.baselineCount == null ? [] : [`Baseline tests executed: ${proof.baselineCount}`]),
    ...(['raw', 'repaired'] as const).flatMap(stage => {
      const row = proof[stage];
      return row ? [`${stage === 'raw' ? 'Raw upgrade' : 'Repaired upgrade'}: ${label(row.category)} · suite ${row.suite}` +
        `${row.suiteCount == null ? '' : ` (${row.suiteCount} tests)`}, output ${row.suiteOutput} · probe ${row.probe}` +
        `${row.probeSkipReason ? ` (${row.probeSkipReason})` : ''}, output ${row.probeOutput}`] : [];
    }),
    ...(proof.repairs ?? []).map((row, index) => `Repair ${index + 1}: ${row.boundary} · ${row.transport ?? row.kind}` +
      ` · exit ${row.exitCode ?? 'not recorded'} · ${row.transportAttempts} transport attempts`),
  ];
}

function finding(entry: PreparedReport['report']['upgrades'][number]): string {
  const issues = issueLines(entry);
  return `<details class="detail" id="${entry.anchor}"><summary>${h(entryTitle(entry))} · ${h(entry.disposition)}${entry.current ? '' : ' · earlier finding'}</summary>
  <p>${pr(entry)}</p>${gate(entry)}${issues.length ? list(issues) : ''}
  ${list([...stageLines(entry), ...proofLines(entry), ...engineeringLines(entry), `Clean install: ${entry.evidence.cleanInstall}`, `Probe integrity: ${entry.evidence.integrity}`])}
  <p class="muted">${h(seenLine(entry))}</p></details>`;
}

function table(name: string, headers: readonly string[], rows: readonly (readonly string[])[], kind = 'wide') {
  return `<div class="table-wrap ${kind}" tabindex="0" role="region" aria-label="${h(name)}"><table class="${kind}"><caption>${h(name)}</caption>
  <thead><tr>${headers.map(label => `<th scope="col">${h(label)}</th>`).join('')}</tr></thead><tbody>${rows.map(row =>
    `<tr>${row.map((cell, index) => index ? `<td>${cell}</td>` : `<th scope="row">${cell}</th>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}

const empty = (text: string) => `<p class="muted">${h(text)}</p>`;
const section = (id: string, title: string, contents: string) => `<section aria-labelledby="${id}"><h2 id="${id}">${title}</h2>${contents}</section>`;

function comparison(entry: UpgradeReportEntry, link: string, disposition: string) {
  const proof = behavior(entry);
  const rows = [['Classification', ...proof.stages.map(stage => stage.result)], ['Existing suite', ...proof.stages.map(stage => stage.suite)],
    ['Locked probe', ...proof.stages.map(stage => stage.probe)], ['Observation', ...proof.stages.map(stage => stage.observation)]];
  return `<article class="compare"><span class="badge${proof.silent ? ' warn' : ''}">${proof.silent ? 'Silent regression · probe detected a change' : 'Behavioral regression · suite/probe attribution requires evidence'}</span>
  <h3>${link}</h3><p>Affected behavior: ${h(proof.affectedBehavior)}</p>
  ${table('Stage A → Stage B → Stage C', ['Check', ...proof.stages.map(stage => stage.label)], rows.map(row => row.map(h)), 'stages')}
  <p><strong>Probe integrity:</strong> ${h(proof.integrity)} · <strong>Clean install:</strong> ${h(proof.cleanInstall)}</p>
  <p><strong>Final disposition:</strong> ${h(disposition)} · <strong>Repair attempts:</strong> ${h(entry.attemptsUsed)}</p>
  ${entry.stageSummary.normalizedDiffSummary ? `<p>${h(entry.stageSummary.normalizedDiffSummary)}</p>` : ''}</article>`;
}

function timelineLine(event: ShiftTimelineEvent): string {
  const run = event.runId ? ` <span class="muted">(${h(event.runId)})</span>` : '';
  const time = utcClock(event.timestamp);
  const stamp = Number.isFinite(Date.parse(event.timestamp)) ? `<time datetime="${h(event.timestamp)}">${h(time)}</time>` : h(time);
  return `<li${event.category === 'Recovery' ? ' class="recovery"' : ''}>${stamp} · <strong>${h(event.category)}</strong>${run}: ${h(event.message)}</li>`;
}

const labels = [['overview', 'Run overview'], ['behavior', 'Behavioral regressions'], ['ready', 'Ready for Review'],
  ['attention', 'Needs Your Attention'], ['local', 'Local results'], ['sonar', 'SonarQube remediation'],
  ['recovery', 'Recovery and reliability'], ['activity', 'Agent activity and resource usage'], ['evidence', 'Upgrade evidence']] as const;

export function htmlReport({ report, groups, behaviorRows, queueOnly, anchors }: PreparedReport): string {
  const link = (entry: UpgradeReportEntry) => `<a href="#${anchors.get(entry)}"><code>${h(entryTitle(entry))}</code></a>`;
  const ready = groups.ready.map(entry => {
    const proof = behavior(entry);
    const final = proof.stages[entry.stageSummary.repairedUpgrade ? 2 : 1];
    return [link(entry), `${pr(entry)}<br><code>${h(entry.headSha ?? unavailable)}</code>`, `${h(gateLabel(entry))}<br>${h(entry.reviewerSummary.decision ?? unavailable)}`,
      `${h(final?.suite ?? unavailable)} / ${h(final?.probe ?? unavailable)}<br>${h(proof.cleanInstall)} · ${h(entry.attemptsUsed)} repair ${entry.attemptsUsed === 1 ? 'attempt' : 'attempts'}`];
  });
  const attention = [...groups.attention, ...groups.deferred].map(entry => [link(entry),
    `<span class="badge warn">${h(entryStatus(entry))}</span> ${pr(entry)}${entry.analystReason ? `<br>${h(entry.analystReason)}` : ''}${entry.diagnosis ? `<br>${h(entry.diagnosis)}` : ''}`, h(nextAction(entry))]);
  attention.push(...queueOnly.map(row => [`<code>${h(`${row.repoName} / ${row.packageName}: ${row.currentVersion} → ${row.targetVersion}`)}</code>`,
    `${h(row.outcome ?? row.status)}${row.reason ? `<br>${h(row.reason)}` : ''}`, h(queueAction(row))]));
  const sonar = [...anchors.keys()].filter(entry => entry.sonarComparison || !['NONE', 'UNRECORDED'].includes(entry.sonarGate.status)).map(entry => [
    link(entry), h(gateLabel(entry)), `<code>${h(entry.sonarGate.analyzedHeadSha ?? unavailable)}</code>${list([...sonarHistory(entry), ...issueLines(entry).filter(line => line.startsWith('SonarQube'))])}`]);
  const tabs = new Map(labels);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Morning Report — ${h(report.shiftId)}</title><style>${reportStyle}</style></head><body><a class="skip" href="#content">Skip to report</a><main id="content">
<header><p class="eyebrow">NightShift / Dependency Guardian ${report.offlineTestEvidence ? '· Offline test evidence — not a production run' : report.synthetic ? '· Synthetic preview' : ''}</p><h1>Morning Report</h1>
<p class="meta"><time datetime="${h(report.startedAt)}">${h(report.startedAt.slice(0, 10))} UTC</time> · Shift <code>${h(report.shiftId)}</code> · <span class="badge">${h(report.runStatus)}</span></p>
<p class="brief">${h(report.briefing)}</p></header><nav aria-label="Report sections">${labels.map(([id, name]) => `<a href="#${id}">${name}</a>`).join('')}</nav>
${section('overview', tabs.get('overview')!, `<dl class="metrics">${metricRows(report.metrics).slice(0, 5).map(([label, value]) => `<div><dt>${h(label)}</dt><dd>${h(value ?? unavailable)}</dd></div>`).join('')}</dl><details class="detail"><summary>More shift metrics</summary>${list(metricRows(report.metrics).slice(5).map(([label, value]) => `${label}: ${value ?? unavailable}`))}${list(shiftLines(report))}</details>`)}
${section('behavior', tabs.get('behavior')!, behaviorRows.length ? behaviorRows.map(entry => comparison(entry, link(entry),
  report.upgrades.find(row => row.idempotencyKey === entry.idempotencyKey && row.current)?.disposition ?? entryStatus(entry))).join('') : empty('No behavioral regression was recorded. This is not proof that every candidate had a probe.'))}
${section('ready', tabs.get('ready')!, ready.length ? table('Exact-head verification as recorded', ['Upgrade', 'PR / head', 'SonarQube / review', 'Suite / probe / clean install'], ready) : empty('No PRs were verified as ready for review.'))}
${section('attention', tabs.get('attention')!, attention.length ? table('Action queue', ['Upgrade', 'Recorded disposition', 'Next action'], attention) : empty('Nothing flagged for human attention.'))}
${section('local', tabs.get('local')!, groups.local.length ? `<ul>${groups.local.map(entry => `<li>${link(entry)} · ${h(entryStatus(entry))} · not published</li>`).join('')}</ul>` : empty('No local-only successes recorded.'))}
${section('sonar', tabs.get('sonar')!, sonar.length ? table('Analysis and issue evidence', ['Upgrade', 'Final gate', 'Analyzed head and history'], sonar) : empty('No PR analysis evidence was recorded.'))}
${section('recovery', tabs.get('recovery')!, `<p class="muted">Times are UTC. Recorded wall-clock duration includes interruption gaps; continuous uptime and avoided duplicate operations are not inferred.</p>
${report.crashRecoveries.length ? list(recoveryLines(report)) : ''}${report.timeline.length ? `<ol class="log">${report.timeline.map(timelineLine).join('')}</ol>` : empty('No timeline events recorded.')}`)}
${section('activity', tabs.get('activity')!, list(report.activity))}
${section('evidence', tabs.get('evidence')!, report.upgrades.length ? report.upgrades.map(finding).join('') : empty('No detailed upgrade findings recorded.'))}
<p class="foot meta">Persisted run evidence · No live rechecks performed by this report.</p></main></body></html>\n`;
}
