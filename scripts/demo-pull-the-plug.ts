import { runMidTirionScenario } from '../tests/fixtures/mid-tirion-scenario.js';

try {
  const { runId, log, markdown } = await runMidTirionScenario();
  process.stdout.write(`Resumed fixture shift ${runId}\n\n=== runs/night-shift.log ===\n${log}\n=== Morning Report ===\n${markdown}\n`);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'The offline recovery demonstration failed');
  process.exitCode = 1;
}
