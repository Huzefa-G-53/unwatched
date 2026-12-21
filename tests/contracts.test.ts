import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config/loader.js';
import {
  parseMigrationPlan, parseMorningReportSummary, parseProbeManifest, parseReviewVerdict,
  parseStageExperimentResult, parseTargetRepoConfig, parseUpgradeCandidate, parseUpgradeCheckpoint,
} from '../src/contracts/schemas.js';

const repo = {
  id: 'example-app', name: 'Example', repoUrl: 'https://github.com/example/app', localPath: '../app',
  baseBranch: 'main', testCommand: 'npm test', sonarProjectKey: 'example_app', maxOpenPrs: 2,
};
const idempotencyKey = 'nightshift/dep-example-app-lib-2.0.0';
const plan = { idempotencyKey, breakingChanges: [], affectedFiles: [], sonarRiskNotes: [], shouldDefer: false, deferReason: null };
const probe = { idempotencyKey, probeFilePath: '.nightshift/probes/lib.test.ts', probeSha256: 'a'.repeat(64), testCaseNames: ['preserves totals'] };
const stage = { stage: 'RAW_UPGRADE', classification: 'BEHAVIORAL_REGRESSION', existingTestsPassed: true, probeTestsPassed: false, normalizedDiffSummary: 'Changed total', durationMs: 20 };
const review = { classification: 'REGRESSION_FIXABLE', confidence: 0.9, evidence: ['Total changed'], repairGuidance: 'Convert units', deferReason: null };
const checkpoint = {
  idempotencyKey, state: 'RAW_TESTED', attemptCount: 0, worktreePath: '.worktrees/lib', branchName: idempotencyKey,
  prNumber: null, sonarGateStatus: 'PENDING', stageHistory: [stage], lastError: null, updatedAt: '2026-01-01T00:00:00.000Z',
};
const summary = {
  runId: 'example-run', candidatesDiscovered: 1, upgradesAttempted: 1, upgradesCompleted: 0,
  upgradedPrs: [], regressionsCaught: 1, regressionsRepaired: 0, quarantinedItems: [],
  crashRecoveries: 0, totalDurationMs: 20, totalCostUsd: 0,
};
const candidate = {
  idempotencyKey, repoId: repo.id, packageName: 'lib', currentVersion: '1.0.0', targetVersion: '2.0.0',
  semverDiff: 'major', advisoryCount: 0, priorityScore: 10,
};

describe('artifact validators', () => {
  it.each([
    [parseTargetRepoConfig, repo], [parseUpgradeCandidate, candidate], [parseMigrationPlan, plan],
    [parseProbeManifest, probe], [parseStageExperimentResult, stage], [parseReviewVerdict, review],
    [parseUpgradeCheckpoint, checkpoint], [parseMorningReportSummary, summary],
  ] as const)('accepts valid artifacts and rejects extra fields', (parse, data) => {
    expect(parse(data, 'artifact')).toEqual(data);
    expect(() => parse({ ...data, extra: 1 }, 'artifact')).toThrow('unexpected field');
  });

  it('rejects an invalid value in each artifact', () => {
    expect(() => parseTargetRepoConfig({ ...repo, maxOpenPrs: 4 }, 'repo')).toThrow('repo.maxOpenPrs');
    expect(() => parseUpgradeCandidate({ ...candidate, advisoryCount: -1 }, 'upgrade')).toThrow('advisoryCount');
    expect(() => parseMigrationPlan({ ...plan, shouldDefer: true })).toThrow('deferReason');
    expect(() => parseProbeManifest({ ...probe, probeSha256: 'a' }, 'probe')).toThrow('probeSha256');
    expect(() => parseStageExperimentResult({ ...stage, stage: 'ORIGINAL' })).toThrow('classification');
    expect(() => parseReviewVerdict({ ...review, confidence: Infinity }, 'review')).toThrow('confidence');
    expect(() => parseUpgradeCheckpoint({ ...checkpoint, stageHistory: [{ ...stage, durationMs: -1 }] }, 'checkpoint')).toThrow('stageHistory[0].durationMs');
    expect(() => parseMorningReportSummary({ ...summary, totalCostUsd: '0' }, 'report')).toThrow('totalCostUsd');
  });

  it('rejects missing fields and URLs with embedded credentials', () => {
    expect(() => parseTargetRepoConfig({}, 'repo')).toThrow('repo.id');
    expect(() => parseTargetRepoConfig({ ...repo, repoUrl: 'https://user:pass@github.com/example/app' }, 'repo')).toThrow('without embedded credentials');
  });
});

describe('config and stub CLI', () => {
  let cwd: string;
  beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'guardian-')); });
  afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

  it('reads dotenv, uses process overrides, and prefers the real config', async () => {
    await writeFile(join(cwd, '.env'), 'WIP_CAP=2\nMAX_RETRIES=1\nNIGHTSHIFT_LLM_MODEL="test model"\n');
    await writeFile(join(cwd, 'repos.json'), JSON.stringify([repo]));
    await writeFile(join(cwd, 'repos.example.json'), 'not JSON');
    const result = await loadConfig({ cwd, dryRun: true, env: { WIP_CAP: '1' } });
    expect(result).toMatchObject({ wipCap: 1, maxRetries: 1, llmModel: 'test model', repos: [repo], repoSource: 'repos.json' });
  });

  it('falls back only when dry-run is explicit and the real file is absent', async () => {
    await writeFile(join(cwd, 'repos.example.json'), JSON.stringify([repo]));
    await expect(loadConfig({ cwd, env: {} })).rejects.toThrow('repos.json not found');
    await expect(loadConfig({ cwd, dryRun: true, env: {} })).resolves.toMatchObject({ repoSource: 'repos.example.json' });
    await writeFile(join(cwd, 'repos.json'), '{');
    await expect(loadConfig({ cwd, dryRun: true, env: {} })).rejects.toThrow('repos.json: invalid JSON');
  });

  it.each(['4', '-1', '1.5', '1e0', ''])('rejects a bad retry limit (%j)', async (value) => {
    await writeFile(join(cwd, 'repos.json'), JSON.stringify([repo]));
    await expect(loadConfig({ cwd, env: { MAX_RETRIES: value } })).rejects.toThrow('MAX_RETRIES');
  });

  it('rejects duplicate IDs and identifies malformed repo fields', async () => {
    const path = join(cwd, 'repos.json');
    await writeFile(path, JSON.stringify([repo, repo]));
    await expect(loadConfig({ cwd, env: {} })).rejects.toThrow('repository IDs must be unique');
    await writeFile(path, JSON.stringify([{ ...repo, testCommand: false }]));
    await expect(loadConfig({ cwd, env: {} })).rejects.toThrow('repos.json[0].testCommand');
  });

  it('persists stub events, resumes by ID, and renders repeatable reports', async () => {
    await writeFile(join(cwd, 'repos.example.json'), JSON.stringify([repo]));
    const result = await runCli(['run', '--dry-run'], cwd);
    const id = result.split('Run: ')[1];
    if (!id) throw new Error('CLI did not return a run ID');
    const path = join(cwd, 'runs', id);
    await expect(runCli(['resume', id], cwd)).resolves.toContain('no workflow replay');
    await runCli(['report', id], cwd);
    const report = await readFile(join(path, 'morning-report.md'), 'utf8');
    expect(report).toContain('Stub commands recorded: 2');
    await runCli(['report', id], cwd);
    expect(await readFile(join(path, 'morning-report.md'), 'utf8')).toBe(report);
    const events = await readFile(join(path, 'events.jsonl'), 'utf8');
    expect(events.trim().split('\n')).toHaveLength(4);
    expect(events).toContain('"type":"report_written"');
    await expect(runCli(['resume', '../outside'], cwd)).rejects.toThrow('runId');
  });
});
