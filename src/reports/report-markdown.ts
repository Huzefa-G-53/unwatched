import { escapeMarkdown as md, markdownLinkTarget, safePrLink } from './report-safety.js';
import { utcClock } from './report-timeline.js';
import type { ShiftTimelineEvent, UpgradeReportEntry } from './report-types.js';
import { behavior, unavailable } from './report-evidence.js';
import { entryStatus, entryTitle, gateLabel, issueLines, metricRows, nextAction, proofLines, queueAction, recoveryLines,
  seenLine, shiftLines, sonarHistory, type PreparedReport } from './report-view.js';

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
  const proof = behavior(entry);
  const final = proof.stages[entry.stageSummary.repairedUpgrade ? 2 : 1];
  return [
    `### ${md(entryTitle(entry))}`,
    '',
    `**${md(entryStatus(entry))}** · ${pr(entry)}`,
    '',
    gate(entry),
    bullets([...proofLines(entry), ...issueLines(entry), `Final suite: ${final?.suite ?? unavailable}; locked probe: ${final?.probe ?? unavailable}`,
      `Clean install: ${proof.cleanInstall}`, `Probe integrity: ${proof.integrity}`, seenLine(entry), `Next: ${nextAction(entry)}`]),
  ].join('\n');
}

function comparison(entry: UpgradeReportEntry): string {
  const proof = behavior(entry);
  const row = (label: string, values: readonly string[]) => `| ${[label, ...values].map(md).join(' | ')} |`;
  return [`### ${md(entryTitle(entry))}`, '',
    proof.silent ? '**Silent regression · probe detected a change**' : 'Behavioral regression; attribution requires suite and probe evidence.',
    ...(proof.repaired ? ['', 'Stage progression: regression caught in Stage B and repaired in Stage C'] : []),
    '', row('Check', proof.stages.map(stage => stage.label)), '| --- | --- | --- | --- |',
    row('Classification', proof.stages.map(stage => stage.result)), row('Existing suite', proof.stages.map(stage => stage.suite)),
    row('Locked probe', proof.stages.map(stage => stage.probe)), row('Observation', proof.stages.map(stage => stage.observation)), '',
    bullets([`Affected behavior: ${proof.affectedBehavior}`, `Clean install: ${proof.cleanInstall}`, `Probe integrity: ${proof.integrity}`])].join('\n');
}

function section(entries: readonly UpgradeReportEntry[], empty: string, format = finding): string {
  return entries.length ? entries.map(format).join('\n\n') : empty;
}

function timelineLine(event: ShiftTimelineEvent): string {
  const run = event.runId ? ` (${md(event.runId)})` : '';
  return `- **${md(utcClock(event.timestamp))}** · ${md(event.category)}${run}: ${md(event.message)}`;
}

export function markdownReport({ report, groups, behaviorRows, queueOnly, anchors }: PreparedReport): string {
  const recoveries = report.crashRecoveries.length;
  return [
    `# NightShift Morning Report — ${md(report.shiftId)}`,
    '', ...(report.offlineTestEvidence ? ['**Offline test evidence — not a production run**', '']
      : report.synthetic ? ['**Synthetic preview · not a production run**', ''] : []),
    `**${md(report.runStatus)}** · ${md(report.briefing)}`, '', '## Run overview', '', bullets(shiftLines(report)),
    ...(recoveries ? ['', `> **Crash recovery:** ${recoveries} ${recoveries === 1 ? 'resume' : 'resumes'} recorded. See the shift log for checkpoints.`] : []),
    '', ...metricRows(report.metrics).map(([label, count]) => `- **${md(label)}:** ${md(count ?? unavailable)}`),
    '', '## Behavioral regressions', '', section(behaviorRows, 'No behavioral regression was recorded.', comparison),
    '', '## Ready for Review', '', section(groups.ready, 'No PRs were verified as ready for review.'),
    '', '## Needs Your Attention', '', section([...groups.attention, ...groups.deferred], queueOnly.length ? '' : 'Nothing flagged for human attention.'),
    ...queueOnly.map(row => `- ${md(`${row.repoName} / ${row.packageName}: ${row.currentVersion} → ${row.targetVersion} · ${row.outcome ?? row.status}${row.reason ? ` · ${row.reason}` : ''} · ${queueAction(row)}`)}`),
    '', '## Local results — not published', '', section(groups.local, 'No local-only successes recorded.'),
    '', '## SonarQube remediation', '', section([...anchors.keys()].filter(entry => entry.sonarComparison || !['NONE', 'UNRECORDED'].includes(entry.sonarGate.status)),
      'No PR analysis evidence was recorded.', entry => `- **${md(entryTitle(entry))}:** ${md(gateLabel(entry))} · ${md(entry.sonarGate.analyzedHeadSha ?? unavailable)}\n${sonarHistory(entry).map(line => `  - ${md(line)}`).join('\n')}`),
    '', '## Recovery and reliability', '', 'Times are UTC. Recorded wall-clock duration includes interruption gaps.', '',
    ...recoveryLines(report).map(line => `- ${md(line)}`),
    report.timeline.length ? report.timeline.map(timelineLine).join('\n') : 'No timeline events recorded.',
    '', '## Agent activity and resource usage', '', bullets(report.activity),
    ...(report.upgrades.some(entry => !entry.current) ? ['', '## Earlier findings', '', section([...anchors.keys()].filter(entry =>
      report.upgrades.some(row => row.anchor === anchors.get(entry) && !row.current)), '', finding)] : []), '',
  ].join('\n');
}
