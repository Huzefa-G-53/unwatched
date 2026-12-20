import { escapeHtml as h, safePrLink } from './report-safety.js';
import { utcClock } from './report-timeline.js';
import type { ShiftTimelineEvent, UpgradeReportEntry } from './report-types.js';
import { entryStatus, entryTitle, gateLabel, issueLines, proofLines, seenLine, shiftLines, stageLines, type PreparedReport } from './report-view.js';

const css = `
:root{color-scheme:light dark;--bg:#f4f7fa;--card:#fff;--ink:#172437;--muted:#42556e;--line:#aebed0;--accent:#105c51;--badge:#d9f2eb;--warn:#7a3500;--warn-bg:#fff0ce}
@media(prefers-color-scheme:dark){:root{--bg:#101822;--card:#192635;--ink:#eff5fc;--muted:#bacbe0;--line:#647b98;--accent:#9de9d6;--badge:#21453f;--warn:#ffdd98;--warn-bg:#503b23}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.55 system-ui,sans-serif;overflow-wrap:anywhere}
main{width:min(100%,76rem);margin:auto;padding:clamp(1rem,4vw,3rem)}
h1,h2,h3,p{margin:0 0 .6rem}h1{font-size:clamp(2rem,5vw,3.25rem);line-height:1.12}h2{margin-top:2rem}
a{color:var(--accent);text-underline-offset:.2em}summary{cursor:pointer;font-weight:650}
.eyebrow,.muted{color:var(--muted)}.eyebrow{text-transform:uppercase;letter-spacing:.12em;font-weight:700;font-size:.8rem}
.kpis,.grid{display:grid;gap:.8rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,20rem),1fr))}
.kpis{grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr));margin:1.2rem 0}
.card,.kpis>div{padding:1rem;background:var(--card);border:1px solid var(--line);border-radius:.75rem}
.kpis dd{font-size:1.7rem;font-weight:750;margin:0}.kpis dt{font-size:.9rem}
.badge,.gate{display:inline-block;border-radius:.5rem;padding:.15rem .5rem;margin:0 .35rem .45rem 0;background:var(--badge);color:var(--accent);font-weight:650}
.attention .badge,.notice{background:var(--warn-bg);color:var(--warn)}.notice{padding:.75rem;border-radius:.5rem}
.gate{background:var(--bg);color:var(--ink);border:1px solid var(--line)}
.commit{font-size:.86rem}.log{padding-left:1.2rem}.log li{margin:.4rem 0}.log time{font-variant-numeric:tabular-nums;font-weight:700}
ul{padding-left:1.3rem}details{border-top:1px solid var(--line);padding-top:.65rem}
`;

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

function finding(entry: UpgradeReportEntry): string {
  const issues = issueLines(entry);
  return `<article class="card"><h3>${h(entryTitle(entry))}</h3>
  <p><span class="badge">${h(entryStatus(entry))}</span> ${pr(entry)}</p>${gate(entry)}
  ${issues.length ? list(issues) : ''}
  <details><summary>Stage A → B → C proof</summary>${list([...stageLines(entry), ...proofLines(entry)])}</details>
  <p class="muted">${h(seenLine(entry))}</p></article>`;
}

function deferredFinding(entry: UpgradeReportEntry): string {
  return `<article class="card"><h3>${h(entryTitle(entry))}</h3><p><span class="badge">Deferred</span></p>
  <p>${h(entry.diagnosis ?? 'No deferral reason recorded.')}</p><p class="muted">${h(seenLine(entry))}</p></article>`;
}

function cards(entries: readonly UpgradeReportEntry[], empty: string, format = finding): string {
  return entries.length ? `<div class="grid">${entries.map(format).join('\n')}</div>` : `<p>${h(empty)}</p>`;
}

function timelineLine(event: ShiftTimelineEvent): string {
  const run = event.runId ? ` <span class="muted">(${h(event.runId)})</span>` : '';
  const time = utcClock(event.timestamp);
  const stamp = Number.isFinite(Date.parse(event.timestamp)) ? `<time datetime="${h(event.timestamp)}">${h(time)}</time>` : h(time);
  return `<li>${stamp} · <strong>${h(event.category)}</strong>${run}: ${h(event.message)}</li>`;
}

export function htmlReport({ report, groups, kpis, nextSteps }: PreparedReport): string {
  const recoveries = report.crashRecoveries.length;
  const local = groups.local.length ? `<section><h2>Local results — not marked Ready</h2>${cards(groups.local, '')}</section>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Executive Morning Report — ${h(report.shiftId)}</title><style>${css}</style></head>
<body><main><header><p class="eyebrow">NightShift · Overnight results</p><h1>Executive Morning Report</h1>
<p class="muted">Shift ${h(report.shiftId)}</p>${shiftLines(report).map(line => `<p>${h(line)}</p>`).join('\n')}
${recoveries ? `<p class="notice"><strong>Crash recovery:</strong> ${h(recoveries)} ${recoveries === 1 ? 'resume' : 'resumes'} recorded. See the shift log for checkpoints.</p>` : ''}
<dl class="kpis">${kpis.map(([name, count]) => `<div><dt>${h(name)}</dt><dd>${h(count)}</dd></div>`).join('')}</dl></header>
<section><h2>Ready to Merge</h2>${cards(groups.ready, 'No PRs were verified as ready for review.')}</section>
<section class="attention"><h2>Needs Your Attention</h2>${cards(groups.attention, 'Nothing flagged for human attention.')}
<h3>Suggested Next Steps</h3>${nextSteps.length ? list(nextSteps) : '<p>No follow-up recorded.</p>'}</section>
<section><h2>Deferred / Skipped</h2>${cards(groups.deferred, 'No deferrals recorded.', deferredFinding)}</section>
${local}
<section><h2>Overnight Shift Log Highlights</h2><p class="muted">Times are UTC.</p>
${report.timeline.length ? `<ol class="log">${report.timeline.map(timelineLine).join('\n')}</ol>` : '<p>No timeline events recorded.</p>'}</section>
</main></body></html>
`;
}
