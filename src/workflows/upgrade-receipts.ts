import { dirname, join, relative, resolve } from 'node:path';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import { withWorkflowLease } from './pr-lifecycle-journal.js';
import type { JsonObject } from '@future-agi/omega-core';
import { inside, object, sha256 } from '../agents/analyst-safety.js';
import { getOmegaCheckpointFile, redactOmegaCredential } from '../integrations/omega-runtime.js';
import type { OmegaRuntime } from '../integrations/omega-runtime.js';
import { assertStateContainsNoCredentials, checkStoreFiles } from '../integrations/state-files.js';

export const upgradePhases = ['WORKTREE_READY', 'BASELINE_PREPARED', 'ANALYST_COMPLETED', 'ENGINEERING_STARTED', 'ENGINEER_COMPLETED', 'PUBLICATION_STARTED',
  'PR_LIFECYCLE_COMPLETED', 'DIAGNOSIS_COMPLETED', 'PIPELINE_FINALIZED'] as const;
export type UpgradePhase = (typeof upgradePhases)[number];
export class UpgradeRecoveryRequired extends Error {
  constructor() { super('Upgrade state cannot be safely recovered'); }
}

export async function upgradeReceipts(runtime: OmegaRuntime, roots: readonly string[], identity: string, binding: string,
  credentials: readonly string[], afterPhase?: (phase: UpgradePhase) => void | Promise<void>) {
  const checkpoint = getOmegaCheckpointFile(runtime);
  if (!checkpoint || runtime.checkpointer.durability !== 'sync') throw new UpgradeRecoveryRequired();
  const directory = dirname(checkpoint);
  if (roots.some(root => !relative(resolve(root), directory) || inside(resolve(root), directory))) throw new UpgradeRecoveryRequired();
  const check = () => checkStoreFiles(checkpoint, [`${checkpoint}.checkpoints.jsonl`, `${checkpoint}.${process.pid}.tmp`]);
  const { app, checkpointer } = runtime;
  const id = sha256(identity);
  const thread = (phase: UpgradePhase) => `nightshift-upgrade-${id}-${phase}`;
  async function read(phase: UpgradePhase) {
    await check();
    const head = await app.getWorkflowState(thread(phase), { checkpointer });
    if (!head) return undefined;
    const saved = await checkpointer.store.get(head.runId);
    const content = object(object(saved?.run.steps.find(step => step.nodeId === 'receipt')?.output)?.content);
    const data = object(content?.data);
    if (saved?.run.status !== 'succeeded' || content?.binding !== binding || content.phase !== phase || !data ||
      content.digest !== sha256(JSON.stringify(data))) throw new UpgradeRecoveryRequired();
    return data;
  }
  async function write(phase: UpgradePhase, data: JsonObject) {
    await check();
    const json = JSON.stringify(data);
    assertStateContainsNoCredentials(json, credentials);
    if (redactOmegaCredential(runtime, json) !== json) throw new Error('Unsafe upgrade receipt');
    const workflow = defineWorkflow({ id: 'nightshift-upgrade', name: 'NightShift upgrade receipt', steps: [
      toolStep('receipt', { name: 'nightshift_upgrade_receipt', description: 'Store a validated upgrade checkpoint.', inputSchema: { type: 'object' },
        execute: async () => ({ binding, phase, digest: sha256(json), data }) }),
    ] });
    const completed = await app.runWorkflow(workflow, {}, { checkpointer, threadId: thread(phase) });
    if (completed.status !== 'succeeded' || !await read(phase)) throw new UpgradeRecoveryRequired();
    await afterPhase?.(phase);
  }
  async function lock<T>(work: () => Promise<T>): Promise<T> {
    await check();
    const lease = join(directory, `nightshift-upgrade-${id}.lease`);
    return withWorkflowLease(lease, work);
  }
  async function latestPhase(): Promise<UpgradePhase | undefined> {
    for (const phase of [...upgradePhases].reverse()) {
      if (await read(phase)) return phase;
    }
    return undefined;
  }
  return { read, write, lock, latestPhase };
}
export type UpgradeReceipts = Awaited<ReturnType<typeof upgradeReceipts>>;
