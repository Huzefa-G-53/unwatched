import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { JsonObject } from '@future-agi/omega-core';
import { diagnosisFallback, diagnoseMigrationFailure, rejectedReview, reviewMigration } from '../agents/independent-reviewer.js';
import type { DiagnosisInput, DiagnosisResult, IndependentReviewInput, IndependentReviewResult } from '../agents/independent-reviewer.js';
import { inside, isMissing } from '../agents/analyst-safety.js';
import { reviewRedactor, reviewSnapshotMatches, validateReviewEvidence } from '../agents/reviewer-context.js';
import type { ReviewSnapshot } from '../agents/reviewer-context.js';
import { getOmegaCheckpointFile } from '../integrations/omega-runtime.js';
import type { OmegaRuntime } from '../integrations/omega-runtime.js';

async function assertCheckpointLocation(runtime: OmegaRuntime, paths: readonly string[]): Promise<void> {
  const checkpoint = getOmegaCheckpointFile(runtime);
  if (!checkpoint || runtime.checkpointer.durability !== 'sync') throw new Error('Checkpoint unavailable');
  const directory = await realpath(dirname(checkpoint));
  if (relative(directory, dirname(checkpoint))) throw new Error('Redirected checkpoint directory');
  for (const path of paths) {
    const root = await realpath(path);
    if (!relative(root, directory) || inside(root, directory)) throw new Error('Checkpoint inside target');
  }
  for (const file of [checkpoint, `${checkpoint}.checkpoints.jsonl`, `${checkpoint}.${process.pid}.tmp`]) {
    const entry = await lstat(file).catch((error: unknown) => { if (!isMissing(error)) throw error; });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('Redirected checkpoint file');
  }
}

function key(input: DiagnosisInput | IndependentReviewInput): string | null {
  try { return validateReviewEvidence(input, reviewRedactor(input, input.runtime)).candidate.idempotencyKey; }
  catch { return null; }
}

async function checkpoint(runtime: OmegaRuntime, mode: 'review' | 'diagnosis', execute: () => Promise<JsonObject>): Promise<void> {
  const workflow = defineWorkflow({ id: `nightshift-independent-${mode}`, name: `NightShift independent ${mode}`, steps: [
    toolStep('outcome', { name: 'nightshift_reviewer_outcome', description: 'Record only independent reviewer outcome metadata.',
      inputSchema: { type: 'object' }, execute }),
  ] });
  // Never resume or reuse an approval: each run observes current input and checkout.
  const { app, checkpointer } = runtime;
  const threadId = `nightshift-independent-${mode}-${randomUUID()}`;
  const run = await app.runWorkflow(workflow, {}, { checkpointer, threadId });
  const saved = await app.getWorkflowState(threadId, { checkpointer });
  if (run.status !== 'succeeded' || !saved || (await checkpointer.store.get(saved.runId))?.run.status !== 'succeeded') {
    throw new Error('Checkpoint unavailable');
  }
}

export async function runIndependentReviewWorkflow(input: IndependentReviewInput): Promise<IndependentReviewResult> {
  let result: IndependentReviewResult | undefined;
  let snapshot: ReviewSnapshot | undefined;
  const started = performance.now();
  try {
    const paths = [input.worktreePath, input.repo.localPath];
    await assertCheckpointLocation(input.runtime, paths);
    await checkpoint(input.runtime, 'review', async () => {
      result = await reviewMigration(input, (value) => { snapshot = value; });
      await assertCheckpointLocation(input.runtime, paths);
      const { verifiedHeadSha, decision, deterministicGatePassed, canPromoteToReady, blockingCodes, llmInvoked } = result;
      // An observation is not a durable authorization: checkout or gate evidence can change.
      return { idempotencyKey: key(input), verifiedHeadSha, decision, deterministicGatePassed, eligibleAtObservation: canPromoteToReady, blockingCodes, llmInvoked,
        durationMs: performance.now() - started };
    });
    if (!result) throw new Error('Missing review outcome');
    if (result.canPromoteToReady && (!snapshot || !await reviewSnapshotMatches(snapshot))) {
      return rejectedReview(['CHECKOUT_DRIFT'], result.verifiedHeadSha, result.llmInvoked);
    }
    return result;
  } catch { return rejectedReview(['CHECKPOINT_FAILED'], result?.verifiedHeadSha, result?.llmInvoked); }
}

export async function runIndependentDiagnosisWorkflow(input: DiagnosisInput & { worktreePath: string }): Promise<DiagnosisResult> {
  let result: DiagnosisResult | undefined;
  const started = performance.now();
  try {
    const paths = [input.worktreePath, input.repo.localPath];
    await assertCheckpointLocation(input.runtime, paths);
    await checkpoint(input.runtime, 'diagnosis', async () => {
      result = await diagnoseMigrationFailure(input);
      await assertCheckpointLocation(input.runtime, paths);
      const { rootCauseCategory, recommendation, blockingCodes, llmInvoked } = result;
      return { idempotencyKey: key(input), rootCauseCategory, recommendation, blockingCodes, llmInvoked, durationMs: performance.now() - started };
    });
    return result ?? diagnosisFallback('CHECKPOINT_FAILED');
  } catch { return diagnosisFallback('CHECKPOINT_FAILED', result?.llmInvoked); }
}
