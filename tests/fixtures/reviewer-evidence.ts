import assert from 'node:assert/strict';
import { parseStageExperimentResult } from '../../src/contracts/schemas.js';

export type PassingUpgradeStage = 'RAW_UPGRADE' | 'REPAIRED_UPGRADE';

// The loopback crash worker sends only candidate identity, not the model prompt.
export function stageCitation(stage: PassingUpgradeStage, probe: 'locked' | 'suite-only'): string {
  return `${stage}: CLEAN_UPGRADE; ${probe === 'locked'
    ? 'existing suite and probe gate passed' : 'existing suite passed; no locked probe was run'}`;
}

export function reviewerCitation(prompt: string, expectedStage: PassingUpgradeStage, probe: 'locked' | 'suite-only'): string {
  const packet = JSON.parse(prompt) as { stages?: unknown[]; requiredApprovalEvidence?: unknown; probeSha256?: unknown };
  const locked = probe === 'locked';
  if (locked) {
    assert(typeof packet.probeSha256 === 'string' && /^[a-f0-9]{64}$/.test(packet.probeSha256), 'Expected a locked probe digest');
  } else assert.equal(packet.probeSha256, undefined);
  assert(Array.isArray(packet.stages), 'Expected an IndependentReviewer evidence packet');
  const baseline = parseStageExperimentResult(packet.stages[0]);
  assert.equal(baseline.stage, 'ORIGINAL');
  assert.equal(baseline.classification, 'BASELINE_PASS');
  assert.equal(baseline.existingTestsPassed, true);
  assert.equal(baseline.probeTestsPassed, locked);
  const stage = parseStageExperimentResult(packet.stages.at(-1));
  assert.equal(stage.stage, expectedStage);
  assert.equal(stage.classification, 'CLEAN_UPGRADE');
  assert.equal(stage.existingTestsPassed, true);
  assert.equal(stage.probeTestsPassed, locked);
  const citation = stageCitation(expectedStage, probe);
  assert.equal(packet.requiredApprovalEvidence, citation);
  return citation;
}
