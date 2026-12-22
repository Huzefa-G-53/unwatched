import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeMorningReportArtifacts } from '../../src/reports/morning-report.js';
import type { BehavioralEvidence, CandidateRecord, MorningReportInput, UpgradeReportEntry } from '../../src/reports/report-types.js';

const start = '2026-03-06T01:00:00.000Z';
const finish = '2026-03-06T07:00:00.000Z';
const head = 'e790aafc3344107b7c4db74662ebe227c7918f42';
const oldHead = '19ef73aa9e58547331b38d9c099af0412fab7210';
const probeDigest = '12'.repeat(32);
const regression: BehavioralEvidence = {
  affectedBehavior: 'Unauthenticated health checks must bypass the login challenge only on the configured route.',
  original: { suite: 'passed', probe: 'passed', observation: 'Configured route returns 200 without a challenge.' },
  raw: { suite: 'passed', probe: 'failed', observation: 'Configured route returns 401 and a Basic challenge.' },
  repaired: { suite: 'passed', probe: 'passed', observation: 'Configured route returns 200; protected routes still return 401.' },
  probeDetectedChange: true, probeIntegrity: 'verified',
  cleanInstall: { head, tree: '3b'.repeat(20), probeDigest, result: 'passed' },
};

function upgrade(packageName: string, options: Partial<UpgradeReportEntry> = {}): UpgradeReportEntry {
  return { idempotencyKey: `preview:${packageName}:4.0.0`, packageName, currentVersion: '3.8.1', targetVersion: '4.0.0',
    repoName: 'mail-gateway', status: 'PROMOTED_READY', headSha: head, prUrl: 'https://example.invalid/mail-gateway/pull/86', prNumber: 86,
    attemptsUsed: 0, durationMs: 63_604, stageSummary: { original: 'BASELINE_PASS', rawUpgrade: 'CLEAN_UPGRADE' },
    antiCheatPassed: true, antiCheatViolations: [], sonarGate: { status: 'OK', analyzedHeadSha: head, matchesExpectedHead: true },
    reviewerSummary: { decision: 'NOISE_FALSE_POSITIVE', canPromoteToReady: true, blockerCount: 0, summary: 'APPROVE' },
    pipelineRunId: `preview-${packageName}`, seenCount: 1, firstSeenAt: start, lastSeenAt: start, ...options };
}

const repaired = upgrade('@gateway/http-authentication-middleware-with-long-package-name', { attemptsUsed: 1, probeDigest,
  stageSummary: { original: 'BASELINE_PASS', rawUpgrade: 'BEHAVIORAL_REGRESSION', repairedUpgrade: 'CLEAN_UPGRADE' }, behavioralEvidence: regression,
  reviewerSummary: { decision: 'NOISE_FALSE_POSITIVE', canPromoteToReady: true, blockerCount: 0, summary: 'APPROVE' },
  sonarComparison: { originalHead: oldHead, conditions: ['New-code coverage: 74%, required 80%'], attempt: 1,
    issues: [{ rule: 'typescript:S3776', key: 'preview-issue-1', disposition: 'not-listed' }] },
});
const draft = upgrade('message-headers', { status: 'KEPT_DRAFT_SONAR_FAILED', repoName: 'delivery-worker',
  prNumber: 41, prUrl: 'https://example.invalid/delivery-worker/pull/41',
  sonarGate: { status: 'ERROR', analyzedHeadSha: head, matchesExpectedHead: true, failingConditions: ['New-code duplication: 9%, maximum 3%'], newIssuesCount: 2 },
  reviewerSummary: { decision: null, canPromoteToReady: null, blockerCount: null, summary: 'Not reviewed' },
});
const local = upgrade('mime-boundary', { status: 'CLEAN_UPGRADE', repoName: 'delivery-worker', headSha: null,
  sonarGate: { status: 'UNRECORDED', analyzedHeadSha: null, matchesExpectedHead: false } });
delete local.prUrl;
delete local.prNumber;
const recovery = { stoppedAt: '2026-03-06T02:15:00.000Z', resumedAt: '2026-03-06T02:21:00.000Z', resumedFromStep: 'ANALYST_COMPLETED', runId: 'preview-pass-1' };

function shift(name: string, upgrades: UpgradeReportEntry[], extra: Partial<MorningReportInput> = {}): MorningReportInput {
  const candidates: CandidateRecord[] = upgrades.map(entry => ({
    idempotencyKey: entry.idempotencyKey, repoName: entry.repoName, packageName: entry.packageName,
    currentVersion: entry.currentVersion, targetVersion: entry.targetVersion, runId: entry.pipelineRunId!, status: 'COMPLETED', outcome: entry.status,
  }));
  return { shiftId: `synthetic-${name}`, synthetic: true, startedAt: start, endedAt: finish, durationMs: 21_600_000,
    configuredDurationMs: 21_600_000, runStatus: 'COMPLETED', reposScanned: upgrades.length ? 2 : 0,
    totalPasses: 2, zeroChangePassesCount: upgrades.length ? 0 : 2, upgrades, candidates, crashRecoveries: [],
    timeline: [], ...extra };
}

const combined = shift('partial', [repaired, draft, local], { runStatus: 'FAILED', stopReason: 'CIRCUIT_BREAKER', crashRecoveries: [recovery],
  tokenUsage: { promptTokens: 8_910, completionTokens: 1_082, totalTokens: 9_992 },
  timeline: [
    { timestamp: start, category: 'Discovery', message: 'First pass recorded three eligible upgrades.' },
    { timestamp: '2026-03-06T04:59:00.000Z', category: 'Promotion', message: 'PR #86 was recorded as ready for review.' },
    { timestamp: finish, category: 'CIRCUIT_BREAKER', message: 'Later passes stopped after repeated discovery errors.' },
  ],
});
combined.candidates = [...(combined.candidates ?? []), { repoName: 'delivery-worker', idempotencyKey: 'preview:queue-limit:2.0.0',
  packageName: 'retry-queue', currentVersion: '1.5.0', targetVersion: '2.0.0', runId: 'preview-retry-queue', status: 'SKIPPED_WIP' }];

export const previewCases = {
  representative: combined,
  success: shift('success', [upgrade('request-decoder')]),
  regression: shift('silent-regression', [repaired]),
  draft: shift('failed-gate', [draft]),
  recovered: shift('recovered', [repaired], { crashRecoveries: [recovery] }),
  empty: shift('empty', []),
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const [name, input] of Object.entries(previewCases)) {
    const artifacts = await writeMorningReportArtifacts({ outputDir: join(process.cwd(), '.artifacts', 'pass-h', name), input });
    console.log(artifacts.html.path);
  }
}
