import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderMorningReportHtml, renderMorningReportMarkdown, writeMorningReportArtifacts } from '../src/reports/morning-report.js';
import { deduplicateShiftFindings, readShiftJournalTimeline, type MorningReportInput, type UpgradeReportEntry } from '../src/reports/report-types.js';
import { Journal } from '../src/runs/journal.js';

const head = '0123456789abcdef'.repeat(2) + '01234567';
const oldHead = 'fedcba9876543210'.repeat(2) + 'fedcba98';
const probeDigest = 'f1'.repeat(32);
const firstSeenAt = '2026-02-10T23:00:00.000Z';
const endedAt = '2026-02-11T07:00:00.000Z';
const lastSeenAt = '2026-02-11T06:00:00.000Z';
const prUrl = 'https://example.test/fork/pull/7';
const noGate = { status: 'NONE', analyzedHeadSha: null, matchesExpectedHead: false } as const;
const noReview = { decision: null, canPromoteToReady: null, blockerCount: null, summary: '' };
const script = '<script>alert(1)</script>';

function upgrade(overrides: Partial<UpgradeReportEntry> = {}): UpgradeReportEntry {
  return {
    idempotencyKey: 'demo:widget:2.0.0', repoName: 'demo', packageName: 'widget',
    currentVersion: '1.0.0', targetVersion: '2.0.0', status: 'PROMOTED_READY', headSha: head,
    prUrl, prNumber: 7, attemptsUsed: 1, durationMs: 15_000, probeDigest,
    stageSummary: { original: 'BASELINE_PASS', rawUpgrade: 'BEHAVIORAL_REGRESSION', repairedUpgrade: 'CLEAN_UPGRADE', normalizedDiffSummary: 'Restored the widget output shape.' },
    antiCheatPassed: true, antiCheatViolations: [],
    sonarGate: { status: 'OK', analyzedHeadSha: head, matchesExpectedHead: true },
    behavioralEvidence: { original: { suite: 'passed', probe: 'passed' }, raw: { suite: 'passed', probe: 'failed' },
      repaired: { suite: 'passed', probe: 'passed' }, probeDetectedChange: true, probeIntegrity: 'verified',
      cleanInstall: { head, tree: 'a'.repeat(40), probeDigest, result: 'passed' } },
    reviewerSummary: { decision: 'NOISE_FALSE_POSITIVE', canPromoteToReady: true, confidence: 0.9, blockerCount: 0, summary: 'Locked probe passed.' },
    seenCount: 1, firstSeenAt, lastSeenAt: firstSeenAt,
    ...overrides,
  };
}

function withoutPr(entry: UpgradeReportEntry): UpgradeReportEntry {
  const result = { ...entry };
  delete result.prUrl;
  delete result.prNumber;
  return result;
}

function deferral(at: string): UpgradeReportEntry {
  return withoutPr(upgrade({ idempotencyKey: 'deferred', packageName: 'blocked', status: 'DEFERRED',
    headSha: null, durationMs: null, stageSummary: {}, antiCheatPassed: null,
    sonarGate: noGate, reviewerSummary: noReview, diagnosis: 'Blocked on the upstream adapter.',
    firstSeenAt: at, lastSeenAt: at }));
}

function shift(upgrades: MorningReportInput['upgrades'] = []): MorningReportInput {
  return {
    shiftId: 'night-10', startedAt: firstSeenAt, endedAt, durationMs: 28_800_000,
    reposScanned: 2, totalPasses: 4, zeroChangePassesCount: 1,
    crashRecoveries: [], upgrades, timeline: [],
  };
}

function richShift(): MorningReportInput {
  const clean = withoutPr(upgrade({ idempotencyKey: 'clean', packageName: 'clean', status: 'CLEAN_UPGRADE',
    attemptsUsed: 0, stageSummary: { original: 'BASELINE_PASS', rawUpgrade: 'CLEAN_UPGRADE', repairedUpgrade: 'CLEAN_UPGRADE' }, sonarGate: noGate, reviewerSummary: noReview }));
  const draft = upgrade({ idempotencyKey: 'draft', packageName: 'draft', status: 'KEPT_DRAFT_SONAR_FAILED',
    prUrl: `${prUrl}0`, prNumber: 70, sonarGate: { status: 'ERROR', analyzedHeadSha: head, matchesExpectedHead: true,
      failingConditions: ['new_coverage: 65%, minimum 80%'] }, diagnosis: 'New code missed the coverage floor.' });
  const abort = withoutPr(upgrade({ idempotencyKey: 'cheat', packageName: 'cheat', status: 'CHEAT_ABORT',
    antiCheatPassed: false, antiCheatViolations: [{ code: 'TEST_SUPPRESSION_ADDED', filePath: 'tests/widget.test.ts',
      lineNumber: 12, snippet: 'skip marker', message: 'New test skip detected.' }], sonarGate: noGate, reviewerSummary: noReview }));
  return {
    ...shift([upgrade(), clean, draft, abort, ...[lastSeenAt, firstSeenAt, '2026-02-11T01:00:00Z', '2026-02-11T05:00:00Z'].map(deferral)]),
    candidatesDiscovered: 12, upgradesAttempted: 4, upgradesCompleted: 2, totalCostUsd: 1.25,
    crashRecoveries: [{ stoppedAt: '2026-02-11T00:05:00Z', resumedAt: '2026-02-11T00:10:00Z', resumedFromStep: 'RAW_UPGRADE', runId: 'run-2' }],
    timeline: [
      { timestamp: lastSeenAt, category: 'Pass', message: 'No new changes.' },
      { timestamp: '2026-02-11T01:58:00+03:00', category: 'Discovery', message: 'Discovery finished.' },
      { timestamp: firstSeenAt, category: 'Pass', message: 'Pass started.' },
    ],
  };
}

it('renders blocked upgrades, skips and reported token totals', () => {
  const statuses = ['BASELINE_FAIL', 'BASELINE_PREPARATION_FAILED', 'RECOVERY_REQUIRED'] as const;
  const input = { ...shift(statuses.map(status => withoutPr(upgrade({ status, idempotencyKey: status,
    headSha: null, sonarGate: noGate, reviewerSummary: noReview })))),
    skippedByMemory: 2, skippedWip: 1, tokenUsage: { promptTokens: 8, completionTokens: 3, totalTokens: 12 } };
  for (const render of [renderMorningReportMarkdown, renderMorningReportHtml]) {
    const output = render(input);
    expect(output).toContain('Needs Your Attention');
    expect(output).toContain('Baseline verification failed');
    expect(output).toContain('Baseline preparation failed');
    expect(output).toContain('Recovery required');
    expect(output).toContain('Skipped by memory: 2');
    expect(output).toContain('Skipped by WIP cap: 1');
    expect(output).toContain('12 total');
  }
});

function readText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

describe('Stage 5 executive morning report', () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nightshift-report-')); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('folds repeated sightings without combining materially different findings or mutating inputs', () => {
    const latest = { ...deferral(lastSeenAt), seenCount: 2 };
    const early = deferral(firstSeenAt);
    const different = { ...early, diagnosis: 'Registry unavailable.' };
    expect(deduplicateShiftFindings([latest, early, different])).toEqual([
      { ...latest, firstSeenAt, lastSeenAt, seenCount: 3 }, different,
    ]);
    expect(latest.firstSeenAt).toBe(lastSeenAt);
    expect(latest.seenCount).toBe(2);
  });

  it('renders proof, the exact analyzed commit, and UTC recovery markers in both formats', () => {
    const input = richShift();
    const markdown = renderMorningReportMarkdown(input);
    const html = renderMorningReportHtml(input);
    expect(markdown).toContain('**Ready PRs:** 1');
    expect(markdown).toContain('**Repairs verified:** 2');
    expect(markdown).toContain('**Local successes:** 1');
    expect(markdown).toContain('**Needs attention:** 3');
    expect(markdown).toContain('**Deferred:** 1');
    expect(markdown).toContain('Aborted by anti');
    expect(markdown).toContain(`SonarQube Gate: **OK · matches PR head** · analyzed ${head.slice(0, 12)} (${head})`);
    expect(html).toContain(`SonarQube Gate: OK · matches PR head · analyzed <code title="${head}">${head.slice(0, 12)}</code>`);
    for (const output of [markdown, html]) {
      for (const text of ['Ready for Review', 'Needs Your Attention', 'Behavioral regressions', 'SonarQube remediation',
        'Local results', 'Recovery and reliability', prUrl, probeDigest.slice(0, 12), 'IndependentReviewer verdict',
        'Seen 4 times', firstSeenAt, lastSeenAt, '00:10', '23:00', '22:58', '$1.25 USD', '65%, minimum 80%']) {
        expect(output).toContain(text);
      }
      expect(output.indexOf('22:58')).toBeLessThan(output.lastIndexOf('00:10'));
      expect(output.indexOf('Resumed from')).toBeLessThan(output.indexOf('No new changes.'));
      expect(output).toContain('Blocked on the upstream adapter.');
      expect(output.match(/Seen 4 times/g)).toHaveLength(1);
    }
    expect(html).toContain('<caption>Stage A → Stage B → Stage C</caption>');
    expect(html).toContain('<details class="detail" id="upgrade-1">');
    expect(html).toContain('TEST_SUPPRESSION_ADDED (tests/widget.test.ts:12)');
    expect(html).not.toMatch(/<(script|link)\b/i);
  });

  it.each([
    { status: 'OK', analyzedHeadSha: oldHead, matchesExpectedHead: true },
    { status: 'OK', analyzedHeadSha: head, matchesExpectedHead: false },
    { status: 'PENDING', analyzedHeadSha: null, matchesExpectedHead: false },
  ] as const)('does not promote on stale, unverified, or missing analysis: %j', sonarGate => {
    const input = shift([upgrade({ sonarGate })]);
    const markdown = renderMorningReportMarkdown(input);
    const html = renderMorningReportHtml(input);
    expect(markdown).toContain('**Ready PRs:** 0');
    expect(markdown).toContain('## Ready for Review\n\nNo PRs were verified as ready for review.');
    expect(html).toContain('<dt>Ready PRs</dt><dd>0</dd>');
    expect(html).toContain('Promotion not verified');
    if (sonarGate.analyzedHeadSha) {
      expect(html).toContain(`${sonarGate.status} · not verified for PR head · analyzed <code title="${sonarGate.analyzedHeadSha}">`);
    } else {
      expect(html).toContain('PENDING · analyzed commit not recorded');
    }
  });

  it('does not list a promotion when review or anti-cheat disagrees with the published status', () => {
    const input = shift([
      upgrade({ antiCheatPassed: false }),
      upgrade({ idempotencyKey: 'review-blocked', reviewerSummary: { ...noReview, canPromoteToReady: false } }),
    ]);
    const html = renderMorningReportHtml(input);
    expect(html).toContain('<dt>Ready PRs</dt><dd>0</dd>');
    expect(html.match(/<span class="badge warn">Promotion not verified<\/span>/g)).toHaveLength(2);
  });

  it('escapes XSS and Markdown injection, rejects unsafe hrefs, and escapes valid href attributes', () => {
    const input = shift([
      upgrade({ packageName: `${script} [click](javascript:alert(1))`, prUrl: 'java\nscript:alert(1)', headSha: script }),
      upgrade({ prUrl: `${prUrl}?a=1&b=2` }),
    ]);
    const withMessage = { ...input, timeline: [{ timestamp: firstSeenAt, category: 'test', message: script }] };
    const html = renderMorningReportHtml(withMessage);
    const markdown = renderMorningReportMarkdown(withMessage);
    expect(html).not.toContain('<script>');
    expect(html).not.toMatch(/href="java/i);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain(`href="${prUrl}?a=1&amp;b=2"`);
    expect(markdown).not.toContain(script);
    expect(markdown).not.toContain('[click](javascript:');
    expect(markdown).not.toContain('](java');
    expect(markdown).toContain(`${prUrl}?a=1&amp;b=2`);
  });

  it('reads persisted journal records and does not claim the stub ran a migration', async () => {
    const journal = await Journal.create(root);
    await journal.append('discover', 'discovery_started', 2);
    await journal.append('run', 'stub_completed', 2);
    const timeline = await readShiftJournalTimeline(root, [journal.runId, journal.runId]);
    expect(timeline).toHaveLength(2);
    expect(timeline[0]).toMatchObject({ category: 'discovery_started', runId: journal.runId });
    const markdown = renderMorningReportMarkdown({ ...shift(), timeline });
    expect(markdown).toContain('Stub finished; no migration ran');
    expect(markdown).toContain('Candidates discovered: not recorded');
  });

  it('reports an empty shift honestly and distinguishes missing cost from recorded zero', () => {
    const input = { ...shift(), totalPasses: 0, totalCostUsd: 0, durationMs: null };
    expect(renderMorningReportMarkdown(input)).toContain('Cost: $0 USD');
    const html = renderMorningReportHtml(input);
    for (const text of ['0 passes recorded', 'duration not recorded', 'Nothing flagged for human attention', 'No timeline events recorded']) {
      expect(html).toContain(text);
    }
  });

  it('redacts credentials and replaces each artifact with reproducible, checksummed bytes', async () => {
    const secrets = ['synthetic-gh', 'sonar with spaces', 'key-with-quote', 'other,key', 'some-token', 'secret-bytes'];
    const diagnostic = `export GITHUB_TOKEN=${secrets[0]} $env:SONAR_TOKEN = '${secrets[1]}' "NIGHTSHIFT_LLM_API_KEY": "${secrets[2]}\\\"hidden" OTHER_API_KEY=${secrets[3]} SOME_TOKEN=${secrets[4]}; APP_SECRET=${secrets[5]}`;
    const input: MorningReportInput = { ...shift([deferral(firstSeenAt), { ...deferral(firstSeenAt), diagnosis: diagnostic }]),
      timeline: [{ timestamp: firstSeenAt, category: 'diagnostics', message: diagnostic }] };
    const names = ['morning-report.html', 'morning-report.json', 'morning-report.md'];
    await writeFile(join(root, 'morning-report.md'), 'Old report');
    const artifacts = await writeMorningReportArtifacts({ outputDir: root, input });
    const redacted = [];
    for (const artifact of Object.values(artifacts)) {
      const bytes = await readFile(artifact.path);
      const contents = bytes.toString('utf8');
      redacted.push(contents);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(artifact.sha256);
      for (const value of secrets) expect(contents).not.toContain(value);
      expect(contents).toContain('REDACTED');
      expect(contents).not.toContain('Old report');
    }
    expect(redacted[0]).toBe(renderMorningReportMarkdown(input));
    expect(redacted[1]).toBe(renderMorningReportHtml(input));
    expect(JSON.parse(await readText(artifacts.json.path))).toMatchObject({ shiftId: input.shiftId, timeline: [{ category: 'diagnostics' }] });
    expect(await writeMorningReportArtifacts({ outputDir: root, input })).toEqual(artifacts);
    expect((await readdir(root)).sort()).toEqual(names);
  });

  it('cleans up the temporary file when the final rename fails', async () => {
    const outputDir = join(root, 'nested');
    await mkdir(join(outputDir, 'morning-report.md'), { recursive: true });
    await expect(writeMorningReportArtifacts({ outputDir, input: shift() })).rejects.toThrow();
    expect(await readdir(outputDir)).toEqual(['morning-report.md']);
  });
});
