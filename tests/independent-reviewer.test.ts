import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { diagnoseMigrationFailure, reviewMigration } from '../src/agents/independent-reviewer.js';
import type { IndependentReviewInput } from '../src/agents/independent-reviewer.js';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { createLockedProbeManifest } from '../src/engine/probe-lock.js';
import { createOmegaRuntime } from '../src/integrations/omega-runtime.js';
import type { OmegaPromptRunner } from '../src/integrations/omega-runtime.js';
import { runIndependentDiagnosisWorkflow, runIndependentReviewWorkflow } from '../src/workflows/independent-reviewer.js';

const secret = 'stage-3c-synthetic-credential';
const verdict = { classification: 'NOISE_FALSE_POSITIVE', confidence: 0.9, evidence: [secret], repairGuidance: null, deferReason: null };
const approve = JSON.stringify({ decision: 'APPROVE', verdict, findings: [] });
const probePath = '.nightshift/probes/fixture.test.mjs';
const pass = { stage: 'REPAIRED_UPGRADE', classification: 'CLEAN_UPGRADE', existingTestsPassed: true, probeTestsPassed: true,
  normalizedDiffSummary: 'synthetic-stage-output', durationMs: 1 } as const;

async function commit(cwd: string) {
  await engineerGit(cwd, 'add', '--all');
  await engineerGit(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'fixture');
  return (await engineerGit(cwd, 'rev-parse', 'HEAD')).trim();
}

function runtimeAt(path: string) {
  return createOmegaRuntime({ omegaStateDir: path, nightshiftLlmApiKey: secret, nightshiftLlmBaseUrl: 'https://example.invalid/v1', nightshiftLlmModel: 'fixture-model' });
}

async function fixture(root: string, raw = false): Promise<IndependentReviewInput> {
  const source = join(root, 'source');
  const worktreePath = join(root, 'linked');
  await mkdir(source);
  await engineerGit(source, 'init');
  await writeFile(join(source, 'app.js'), '// baseline\n');
  const dependencies = (version: string) => ({ widget: version });
  const install = async (cwd: string, version: string) => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ dependencies: dependencies(version) }));
    await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ lockMarker: 'LOCKFILE-BODY', packages: {
      '': { dependencies: dependencies(version) }, 'node_modules/widget': { version },
    } }));
  };
  await install(source, '1.0.0');
  const baseRef = await commit(source);
  await engineerGit(source, 'worktree', 'add', '--detach', worktreePath, baseRef);
  await install(worktreePath, '2.0.0');
  if (!raw) await writeFile(join(worktreePath, 'app.js'), `// ${secret}\n// DEPLOY_TOKEN=unknown-fixture-credential\n${'// large evidence\n'.repeat(600)}// clipped-end\n`);
  const headSha = await commit(worktreePath);
  await mkdir(join(worktreePath, '.nightshift', 'probes'), { recursive: true });
  await writeFile(join(worktreePath, probePath), 'throw new Error("Do not execute this probe");\n');
  const idempotencyKey = 'fixture-widget-2';
  const probeManifest = await createLockedProbeManifest(worktreePath, idempotencyKey, probePath, ['fixture probe']);
  return {
    runtime: await runtimeAt(join(root, 'state')), worktreePath, baseRef, headSha, probeManifest,
    draftPrNumber: 7, sonarGate: { status: 'OK', headSha, projectKey: 'fixture', pullRequestNumber: 7 },
    stageBinding: { kind: 'commit', sha: headSha, probeSha256: probeManifest.probeSha256 },
    stageAResult: { ...pass, stage: 'ORIGINAL', classification: 'BASELINE_PASS' },
    repo: { id: 'fixture', name: 'Fixture', localPath: source, repoUrl: 'https://example.invalid/fixture', baseBranch: 'main',
      testCommand: 'intentionally-nonexistent', sonarProjectKey: 'fixture', maxOpenPrs: 1 },
    candidate: { repoId: 'fixture', idempotencyKey, packageName: 'widget', currentVersion: '1.0.0', targetVersion: '2.0.0',
      semverDiff: 'major', priorityScore: 1, advisoryCount: 0 },
    migrationPlan: { idempotencyKey, affectedFiles: ['app.js'], breakingChanges: [secret], sonarRiskNotes: [], shouldDefer: false, deferReason: null },
    ...(raw ? { stageBResult: { ...pass, stage: 'RAW_UPGRADE' } } : { stageCResult: pass }),
    sonarIssues: [{ key: 'fixture', rule: 'fixture-rule', severity: 'MAJOR', component: 'fixture:app.js', line: 1, message: secret }],
    baselineTestCount: 3, candidateTestCount: 3,
  };
}

function fake(...replies: string[]) {
  let index = 0;
  const runner = vi.fn<OmegaPromptRunner>(async () => ({ content: replies[index++] ?? approve }));
  return runner;
}

describe('IndependentReviewer offline linked worktrees', { timeout: 30_000 }, () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nightshift reviewer ')); });
  afterEach(async () => { await rm(root, { recursive: true, maxRetries: 3, retryDelay: 100 }); });

  it.each(['HEAD_MISMATCH', 'STAGE_NOT_PASSING', 'STAGE_BINDING_MISSING', 'STAGE_BINDING_STALE', 'SONAR_GATE_MISSING',
    'SONAR_GATE_FAILED', 'SONAR_GATE_STALE', 'SONAR_TARGET_MISMATCH', 'TEST_COUNT_REDUCED', 'PROBE_HASH_MISMATCH', 'TEST_SUPPRESSION_ADDED'] as const)(
    'short circuits on %s', async (code) => {
      const input = await fixture(root);
      const runner = fake();
      const overrides: Record<typeof code, Partial<IndependentReviewInput>> = {
        HEAD_MISMATCH: { headSha: input.baseRef }, STAGE_NOT_PASSING: { stageCResult: { ...pass, existingTestsPassed: false } },
        STAGE_BINDING_MISSING: {}, STAGE_BINDING_STALE: { stageBinding: { kind: 'commit', sha: input.baseRef } }, SONAR_GATE_MISSING: {},
        SONAR_GATE_FAILED: { sonarGate: { ...input.sonarGate!, status: 'ERROR' } },
        SONAR_GATE_STALE: { sonarGate: { ...input.sonarGate!, headSha: input.baseRef } }, SONAR_TARGET_MISMATCH: { draftPrNumber: 8 },
        TEST_COUNT_REDUCED: { candidateTestCount: null }, PROBE_HASH_MISMATCH: {}, TEST_SUPPRESSION_ADDED: {},
      };
      if (code === 'STAGE_BINDING_MISSING') delete input.stageBinding;
      if (code === 'SONAR_GATE_MISSING') delete input.sonarGate;
      if (code === 'PROBE_HASH_MISMATCH') await writeFile(join(input.worktreePath, probePath), '// changed');
      if (code === 'TEST_SUPPRESSION_ADDED') await writeFile(join(input.worktreePath, 'extra.test.js'), 'test.skip("synthetic", () => {});\n');
      const result = await reviewMigration({ ...input, ...overrides[code], runner });
      expect(result).toMatchObject({ decision: 'REJECT', canPromoteToReady: false, llmInvoked: false, deterministicGatePassed: false });
      expect(result.blockingCodes).toContain(code);
      expect(runner).not.toHaveBeenCalled();
    });

  it('approves a committed revision without mutating its worktree or index and bounds the packet deterministically', async () => {
    const input = await fixture(root);
    const runner = fake();
    const indexPath = (await engineerGit(input.worktreePath, 'rev-parse', '--path-format=absolute', '--git-path', 'index')).trim();
    const index = await readFile(indexPath);
    const status = await engineerGit(input.worktreePath, 'status', '--porcelain=v1');
    const result = await reviewMigration({ ...input, runner });
    expect(result).toMatchObject({ canPromoteToReady: true, deterministicGatePassed: true, decision: 'APPROVE', verifiedHeadSha: input.headSha });
    await reviewMigration({ ...input, runner });
    const [agent, prompt, options] = runner.mock.calls[0]!;
    expect(agent).toMatchObject({ memory: false });
    expect(options).toMatchObject({ askAgents: false, maxTurns: 1, maxModelCalls: 1 });
    expect(prompt).toBe(runner.mock.calls[1]?.[1]);
    expect(prompt.length).toBeLessThanOrEqual(28_000);
    expect(prompt).toContain('[omitted: evidence limit]');
    expect(prompt).toContain('package-lock.json');
    for (const forbidden of [secret, 'unknown-fixture-credential', 'LOCKFILE-BODY', 'clipped-end']) expect(prompt).not.toContain(forbidden);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(await readFile(indexPath)).toEqual(index);
    expect(await engineerGit(input.worktreePath, 'status', '--porcelain=v1')).toBe(status);
  });

  it('supports successful raw stages bound to the tree but never promotes a local-only approval', async () => {
    const input = await fixture(root, true);
    const sha = (await engineerGit(input.worktreePath, 'rev-parse', 'HEAD^{tree}')).trim();
    const bound = { ...input, stageBinding: { kind: 'tree' as const, sha, probeSha256: input.probeManifest?.probeSha256 ?? '' }, runner: fake() };
    expect(await reviewMigration(bound)).toMatchObject({ decision: 'APPROVE', canPromoteToReady: true });
    expect(await reviewMigration({ ...bound, requireSonarGateOk: false })).toMatchObject({ decision: 'APPROVE', canPromoteToReady: false });
  });

  it.each([
    ['REJECT', 'NOISE_FALSE_POSITIVE', [], 'REJECT'],
    ['APPROVE', 'REGRESSION_FIXABLE', [], 'REQUEST_CHANGES'],
    ['APPROVE', 'NOISE_FALSE_POSITIVE', [{ severity: 'BLOCKER', category: 'test', message: secret }], 'REQUEST_CHANGES'],
  ])('does not promote %s with %s', async (decision, classification, findings, expected) => {
    const input = await fixture(root);
    const runner = fake(JSON.stringify({ decision, verdict: { ...verdict, classification }, findings }));
    expect(await reviewMigration({ ...input, runner })).toMatchObject({ decision: expected, canPromoteToReady: false });
  });

  it('retries invalid responses once without exposing the response and fails closed on provider errors', async () => {
    const input = await fixture(root);
    const retry = fake(secret, approve);
    expect(await reviewMigration({ ...input, runner: retry })).toMatchObject({ canPromoteToReady: true });
    expect(retry.mock.calls[1]?.[1]).not.toContain(secret);
    expect(retry.mock.calls[1]?.[1]).not.toContain('synthetic-stage-output');
    const invalid = fake(secret, '{}');
    expect(await reviewMigration({ ...input, runner: invalid })).toMatchObject({ blockingCodes: ['REPLY_INVALID'], decision: 'REJECT' });
    expect(invalid).toHaveBeenCalledTimes(2);
    const runner = vi.fn<OmegaPromptRunner>(async () => { throw new Error(secret); });
    const result = await reviewMigration({ ...input, runner });
    expect(result.blockingCodes).toEqual(['MODEL_FAILED']);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('invalidates approval if the checkout changes during review', async () => {
    const input = await fixture(root);
    const runner: OmegaPromptRunner = async () => {
      await writeFile(join(input.worktreePath, 'app.js'), '// changed during review');
      return { content: approve };
    };
    expect(await reviewMigration({ ...input, runner })).toMatchObject({ blockingCodes: ['CHECKOUT_DRIFT'], canPromoteToReady: false });
  });

  it('checkpoints only metadata, never reuses stale approval, and rejects unsafe checkpoint locations', async () => {
    const input = await fixture(root);
    const runner = fake();
    expect(await runIndependentReviewWorkflow({ ...input, runner })).toMatchObject({ canPromoteToReady: true });
    const stale = await runIndependentReviewWorkflow({ ...input, runner, sonarGate: { ...input.sonarGate!, headSha: input.baseRef } });
    expect(stale).toMatchObject({ llmInvoked: false, blockingCodes: ['SONAR_GATE_STALE'] });
    const records = JSON.stringify(await input.runtime.checkpointer.store.list('succeeded'));
    expect(records).toContain(input.headSha);
    for (const forbidden of [secret, 'synthetic-stage-output', 'LOCKFILE-BODY', 'repairGuidance', 'Schema correction']) expect(records).not.toContain(forbidden);
    const runtime = await runtimeAt(join(input.worktreePath, 'unsafe-state'));
    expect(await runIndependentReviewWorkflow({ ...input, runner, runtime })).toMatchObject({ blockingCodes: ['CHECKPOINT_FAILED'], llmInvoked: false });
    const redirectedState = join(root, 'redirected-state');
    const redirected = await runtimeAt(redirectedState);
    const probe = join(input.worktreePath, probePath);
    const before = await readFile(probe);
    await link(probe, join(redirectedState, 'checkpoints', 'runs.json.checkpoints.jsonl'));
    expect(await runIndependentReviewWorkflow({ ...input, runner, runtime: redirected })).toMatchObject({ blockingCodes: ['CHECKPOINT_FAILED'], llmInvoked: false });
    expect(await readFile(probe)).toEqual(before);
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('validates and checkpoints advice, with one correction and an escalation fallback', async () => {
    const input = await fixture(root);
    const reply = JSON.stringify({ rootCauseCategory: 'BREAKING_API', recommendation: 'RETRY_WITH_HINT', conciseReason: secret, actionableHint: 'synthetic-hint' });
    const runner = fake('invalid', reply);
    expect(await runIndependentDiagnosisWorkflow({ ...input, runner })).toMatchObject({ rootCauseCategory: 'BREAKING_API',
      recommendation: 'RETRY_WITH_HINT', conciseReason: '[REDACTED]' });
    expect(runner).toHaveBeenCalledTimes(2);
    const records = JSON.stringify(await input.runtime.checkpointer.store.list('succeeded'));
    expect(records).toContain('BREAKING_API');
    expect(records).not.toContain('synthetic-hint');
    expect(records).not.toContain(secret);
    expect(await diagnoseMigrationFailure({ ...input, runner: fake('{}', '{}') })).toMatchObject({ rootCauseCategory: 'UNKNOWN',
      recommendation: 'ESCALATE_HUMAN', blockingCodes: ['REPLY_INVALID'] });
  });
});
