import assert from 'node:assert/strict';
import { parseStageExperimentResult } from '../../src/contracts/schemas.js';

export type PassingUpgradeStage = 'RAW_UPGRADE' | 'REPAIRED_UPGRADE';

// The loopback crash worker sends only candidate identity, not the model prompt.
export function stageCitation(stage: PassingUpgradeStage): string {
  return `${stage}: CLEAN_UPGRADE; existing suite and probe gate passed`;
}

export function reviewerCitation(prompt: string, expectedStage: PassingUpgradeStage): string {
  const packet = JSON.parse(prompt) as { stages?: unknown[]; requiredApprovalEvidence?: unknown };
  assert(Array.isArray(packet.stages), 'Expected an IndependentReviewer evidence packet');
  const baseline = parseStageExperimentResult(packet.stages[0]);
  assert.equal(baseline.stage, 'ORIGINAL');
  assert.equal(baseline.classification, 'BASELINE_PASS');
  assert(baseline.existingTestsPassed && baseline.probeTestsPassed);
  const stage = parseStageExperimentResult(packet.stages.at(-1));
  assert.equal(stage.stage, expectedStage);
  assert.equal(stage.classification, 'CLEAN_UPGRADE');
  assert(stage.existingTestsPassed && stage.probeTestsPassed);
  assert.equal(packet.requiredApprovalEvidence, stageCitation(expectedStage));
  return packet.requiredApprovalEvidence as string;
}
