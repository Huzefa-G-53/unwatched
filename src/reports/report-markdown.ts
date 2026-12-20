import { escapeMarkdown as md, markdownLinkTarget, safePrLink } from './report-safety.js';
import { utcClock } from './report-timeline.js';
import type { ShiftTimelineEvent, UpgradeReportEntry } from './report-types.js';
import { entryStatus, entryTitle, gateLabel, issueLines, proofLines, seenLine, shiftLines, stageLines, type PreparedReport } from './report-view.js';

function bullets(lines: readonly string[]): string {
  return lines.map(line => `- ${md(line)}`).join('\n');
}

function pr(entry: UpgradeReportEntry): string {
  const link = safePrLink(entry.prUrl);
  const label = entry.prNumber === undefined ? 'Open PR' : `PR #${entry.prNumber}`;
  if (link) return `[${md(label)}](${markdownLinkTarget(link)})`;
  return entry.prNumber === undefined ? 'No PR link recorded' : md(`${label} · link unavailable`);
}

function gate(entry: UpgradeReportEntry): string {
  const sha = entry.sonarGate.analyzedHeadSha;
  const commit = sha ? ` · analyzed ${md(sha.slice(0, 12))} (${md(sha)})` : '';
  return `- SonarQube Gate: **${md(gateLabel(entry))}**${commit} · PR head: ${md(entry.headSha ?? 'not recorded')}`;
}

function finding(entry: UpgradeReportEntry): string {
  return [
    `### ${md(entryTitle(entry))}`,
    '',
    `**${md(entryStatus(entry))}** · ${pr(entry)}`,
    '',
    gate(entry),
    bullets([...stageLines(entry), ...proofLines(entry), ...issueLines(entry), seenLine(entry)]),
  ].join('\n');
}

function deferredFinding(entry: UpgradeReportEntry): string {
  return `- **${md(entryTitle(entry))}** — ${md(entry.diagnosis ?? 'No deferral reason recorded.')} ${md(seenLine(entry))}`;
}

function section(entries: readonly UpgradeReportEntry[], empty: string, format = finding): string {
  return entries.length ? entries.map(format).join('\n\n') : empty;
}

function timelineLine(event: ShiftTimelineEvent): string {
  const run = event.runId ? ` (${md(event.runId)})` : '';
  return `- **${md(utcClock(event.timestamp))}** · ${md(event.category)}${run}: ${md(event.message)}`;
}

export function markdownReport({ report, groups, kpis, nextSteps }: PreparedReport): string {
  const recoveries = report.crashRecoveries.length;
  return [
    `# Executive Morning Report — ${md(report.shiftId)}`,
    '', bullets(shiftLines(report)),
    ...(recoveries ? ['', `> **Crash recovery:** ${recoveries} ${recoveries === 1 ? 'resume' : 'resumes'} recorded. See the shift log for checkpoints.`] : []),
    '', ...kpis.map(([label, count]) => `- **${md(label)}:** ${md(count)}`),
    '', '## Ready to Merge', '', section(groups.ready, 'No PRs were verified as ready for review.'),
    '', '## Needs Your Attention', '', section(groups.attention, 'Nothing flagged for human attention.'),
    '', '### Suggested Next Steps', '', nextSteps.length ? bullets(nextSteps) : 'No follow-up recorded.',
    '', '## Deferred / Skipped', '', section(groups.deferred, 'No deferrals recorded.', deferredFinding),
    ...(groups.local.length ? ['', '## Local results — not marked Ready', '', section(groups.local, '')] : []),
    '', '## Overnight Shift Log Highlights', '', 'Times are UTC.', '',
    report.timeline.length ? report.timeline.map(timelineLine).join('\n') : 'No timeline events recorded.',
    '',
  ].join('\n');
}
