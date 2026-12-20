const messages = {
  INVALID_INPUT: 'Invalid migration analyst inputs or mismatched upgrade identity.',
  PLAN_INVALID: 'MigrationAnalyst did not return a valid plan after correction.',
  OMEGA_FAILED: 'MigrationAnalyst could not complete the model call.',
  PROBE_INVALID: 'MigrationAnalyst returned an invalid probe artifact.',
  PROBE_PATH: 'Probe path is unsafe or already occupied.',
  BASELINE_CHANGED: 'The worktree does not match the clean pinned baseline.',
  BASELINE_FAILED: 'The existing baseline suite did not pass.',
  PROBE_SETUP: 'The probe runner could not be configured or complete execution.',
  PROBE_FAILED: 'The behavioral probe did not pass on the baseline after repair.',
  PROBE_CHANGED: 'The behavioral probe changed during baseline verification.',
  CHECKPOINT_FAILED: 'MigrationAnalyst could not persist or verify its checkpoint.',
} as const;

export class MigrationAnalystError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'MigrationAnalystError';
  }
}
