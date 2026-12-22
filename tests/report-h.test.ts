import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { renderMorningReportHtml, renderMorningReportMarkdown, writeMorningReportArtifacts } from '../src/reports/morning-report.js';
import { prepareReport } from '../src/reports/report-view.js';
import { generateShiftReport } from '../src/workflows/shift-report.js';
import { previewCases } from './fixtures/report-h-preview.js';

it('counts unique candidates, real pipeline runs, and recovery events separately across resumes', () => {
  const input = structuredClone(previewCases.representative);
  const [first] = input.candidates ?? [];
  expect(first).toBeDefined();
  if (!first) throw new Error('Missing fixture candidate');
  input.candidates = [...(input.candidates ?? []), first, { ...first, outcome: 'SKIPPED_BY_MEMORY', runId: 'memory-skip' }];
  input.crashRecoveries = [...input.crashRecoveries, ...input.crashRecoveries];
  const { report } = prepareReport(input);
  expect(report.metrics).toMatchObject({ unique: 4, attempted: 3, recordedAttempts: 3, recoveryEvents: 1,
    ready: 1, retainedDrafts: 1, capacity: 1, localSuccesses: 1, needsAttention: 2, silentRegressions: 1 });
  expect(report.timeline.filter(event => event.category === 'Recovery')).toHaveLength(1);
});

it.each(['suite failed', 'no probe attribution', 'legacy classifications', 'no lock'] as const)(
  'does not label an unproven regression silent (%s)', (condition) => {
    const input = structuredClone(previewCases.regression);
    const entry = input.upgrades[0];
    const raw = entry?.behavioralEvidence?.raw;
    if (!entry || !raw || !entry.behavioralEvidence) throw new Error('Missing fixture evidence');
    if (condition === 'suite failed') raw.suite = 'failed';
    if (condition === 'no probe attribution') entry.behavioralEvidence.probeDetectedChange = false;
    if (condition === 'legacy classifications') delete entry.behavioralEvidence;
    if (condition === 'no lock') delete entry.probeDigest;
    const output = prepareReport(input).report;
    expect(output.metrics).toMatchObject({ behavioralRegressions: 1, silentRegressions: 0 });
    expect(output.upgrades[0]?.evidence.silent).toBe(false);
  },
);

it('reports a verified repair even when the existing suite caught the regression', () => {
  const input = structuredClone(previewCases.regression);
  const raw = input.upgrades[0]?.behavioralEvidence?.raw;
  if (!raw) throw new Error('Missing raw stage');
  raw.suite = 'failed';
  const { report } = prepareReport(input);
  expect(report.metrics).toMatchObject({ behavioralRegressions: 1, silentRegressions: 0, repaired: 1 });
  for (const render of [renderMorningReportHtml, renderMorningReportMarkdown]) {
    expect(render(input)).toContain('regression caught in Stage B and repaired in Stage C');
  }
});

it('does not infer a repaired regression or readiness from stage classifications alone', () => {
  const input = structuredClone(previewCases.regression);
  delete input.upgrades[0]?.behavioralEvidence;
  const { report } = prepareReport(input);
  expect(report.metrics).toMatchObject({ behavioralRegressions: 1, silentRegressions: 0, repaired: 0, ready: 0 });
  expect(renderMorningReportMarkdown(input)).not.toContain('regression caught in Stage B and repaired in Stage C');
});

it('does not report Ready when final suite evidence contradicts the promotion receipt', () => {
  const input = structuredClone(previewCases.regression);
  const repaired = input.upgrades[0]?.behavioralEvidence?.repaired;
  if (!repaired) throw new Error('Missing repaired stage');
  repaired.suite = 'failed';
  expect(prepareReport(input).report.metrics.ready).toBe(0);
});

it('retains earlier evidence without letting prior promotion override a later rejection', () => {
  const input = structuredClone(previewCases.regression);
  const previous = input.upgrades[0];
  if (!previous) throw new Error('Missing fixture upgrade');
  input.upgrades = [previous, { ...previous, status: 'KEPT_DRAFT_REVIEW_REJECTED', lastSeenAt: input.endedAt,
    reviewerSummary: { ...previous.reviewerSummary, canPromoteToReady: false, blockerCount: 1 } }];
  const { report } = prepareReport(input);
  expect(report.metrics).toMatchObject({ ready: 0, retainedDrafts: 1 });
  expect(report.upgrades.map(({ current, readyForReview }) => [current, readyForReview])).toEqual([[false, false], [true, false]]);
  for (const render of [renderMorningReportHtml, renderMorningReportMarkdown]) {
    expect(render(input)).toContain('Address the independent review blockers');
  }
});

it('keeps structured and human evidence consistent and repeatable, without credentials or unsafe links', async () => {
  const input = structuredClone(previewCases.representative);
  const entry = input.upgrades[0];
  if (!entry?.behavioralEvidence) throw new Error('Missing fixture evidence');
  entry.behavioralEvidence.affectedBehavior = '<img src=x onerror=alert(1)> Authorization: Bearer secret-fixture-bytes';
  const local = input.upgrades[2];
  if (!local) throw new Error('Missing local fixture');
  local.prUrl = 'https://example.invalid/path?access_token=fixture-query-secret';
  const root = await mkdtemp(join(tmpdir(), 'nightshift-h-report-'));
  try {
    const artifacts = await writeMorningReportArtifacts({ outputDir: root, input });
    const json = await readFile(artifacts.json.path, 'utf8');
    const html = await readFile(artifacts.html.path, 'utf8');
    const markdown = await readFile(artifacts.markdown.path, 'utf8');
    expect(JSON.parse(json)).toMatchObject({ metrics: { ready: 1, silentRegressions: 1, localSuccesses: 1 }, upgrades: [
      { evidence: { silent: true, cleanInstall: 'Passed on verified head' }, readyForReview: true },
      { evidence: { cleanInstall: 'Not recorded' }, readyForReview: false }, { readyForReview: false },
    ] });
    for (const output of [html, markdown]) {
      expect(output).toContain('Silent regression · probe detected a change');
      expect(output).toContain('Passed on verified head');
      expect(output).toContain('Not listed in available results; resolution unverified');
      expect(output).toContain('mime-boundary');
      expect(output).not.toContain('<img');
    }
    for (const output of [json, html, markdown]) expect(output).not.toMatch(/secret-fixture-bytes|fixture-query-secret/);
    expect(await writeMorningReportArtifacts({ outputDir: root, input })).toEqual(artifacts);
    expect(html).toContain('href="#upgrade-1"');
    expect(html).toContain('id="upgrade-1"');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('reads persisted overnight policy and distinguishes a checkpoint and a missing pass from a completed shift', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-h-manifest-'));
  try {
    const runsRoot = join(root, 'runs');
    const runId = 'synthetic-overnight';
    const state = join(runsRoot, runId);
    await mkdir(state, { recursive: true });
    await mkdir(join(runsRoot, 'missing-pass'));
    const { startedAt, endedAt } = previewCases.empty;
    await writeFile(join(state, 'overnight.json'), JSON.stringify({ version: 1, startedAt, updatedAt: endedAt,
      passes: ['missing-pass'], stop: null, policy: { durationMs: 21_600_000 } }));
    const artifacts = await generateShiftReport({ runsRoot, runId, outside: [], outputDir: join(root, 'report') });
    const report = JSON.parse(await readFile(artifacts.json.path, 'utf8'));
    expect(report).toMatchObject({ runStatus: 'UNVERIFIED', lastRecordedAt: endedAt, missingPasses: 1,
      configuredDurationMs: 21_600_000, metrics: { unique: 0, attempted: 0 } });
    const html = await readFile(artifacts.html.path, 'utf8');
    expect(html).toContain('Run evidence may be incomplete.');
    expect(html).toContain('last checkpoint');
    expect(html).not.toContain('No eligible upgrades were recorded.');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('marks the empty preview and does not infer agent activity or cost', () => {
  const report = prepareReport(previewCases.empty).report;
  expect(report.briefing).toContain('No eligible upgrades were recorded.');
  expect(report.activity.join(' ')).toMatch(/Omega: token usage not recorded.*Cost: not recorded/);
  const html = renderMorningReportHtml(previewCases.empty);
  expect(html).toContain('Synthetic preview');
  expect(html).toContain('No detailed upgrade findings recorded.');
});
