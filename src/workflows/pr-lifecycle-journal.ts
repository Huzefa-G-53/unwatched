import { lstat, mkdir, open, readFile, readdir, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import { defineWorkflow, toolStep } from '@future-agi/omega-core';
import type { JsonObject } from '@future-agi/omega-core';
import { inside, isMissing, object, sha256 } from '../agents/analyst-safety.js';
import { getOmegaCheckpointFile } from '../integrations/omega-runtime.js';
import { stateDirectory, stateFile } from '../integrations/state-files.js';
import { captureProcessIdentity, parseProcessIdentity, processLiveness } from '../engine/process-identity.js';
import type { OmegaRuntime } from '../integrations/omega-runtime.js';
import { uncertainWriterLease } from '../engine/process-tree.js';

async function removeEmptyDirectory(path: string): Promise<void> {
  try { await rmdir(path); }
  catch (error) {
    if (!isMissing(error) && !(error instanceof Error && 'code' in error && ['ENOTEMPTY', 'EEXIST'].includes(String(error.code)))) throw error;
  }
}

async function clearDeadOwner(path: string, reclaimUnconfirmed?: (ownerPid: number) => Promise<boolean>): Promise<void> {
  const entry = await lstat(path).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  if (!entry) return;
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Unsafe PR lifecycle lease');
  const owners: string[] = await readdir(path).catch((error: unknown) => { if (!isMissing(error)) throw error; return []; });
  const fenced = owners.includes('writer-unconfirmed');
  const ownerFiles = owners.filter(name => name !== 'writer-unconfirmed');
  if (ownerFiles.length > 1) throw new Error('Unsafe PR lifecycle lease');
  if (fenced && (!reclaimUnconfirmed || ownerFiles.length !== 1)) {
    throw new Error('Checkout lease retained: writer termination is unconfirmed');
  }
  const owner = ownerFiles[0];
  if (owner) {
    const match = /^owner-([1-9][0-9]{0,9})-[a-f0-9-]{36}$/.exec(owner);
    if (!match) throw new Error('Unsafe PR lifecycle lease');
    const file = join(path, owner);
    if (!await stateFile(file)) throw new Error('PR lifecycle lease changed');
    const text = await readFile(file, 'utf8');
    const data = text ? object(JSON.parse(text)) : undefined;
    const ownerPid = Number(match[1]);
    if (text && (!data || data.ownerPid !== ownerPid)) throw new Error('Invalid PR lifecycle lease owner');
    if (await processLiveness(ownerPid, parseProcessIdentity(data ?? {})) === 'alive') {
      throw new Error('PR lifecycle lease is already held');
    }
    if (fenced) {
      const fenceFile = join(path, 'writer-unconfirmed');
      if (!await stateFile(fenceFile) || !await reclaimUnconfirmed!(ownerPid)) {
        throw new Error('Checkout lease retained: writer termination is unconfirmed');
      }
      await unlink(fenceFile).catch((error: unknown) => { if (!isMissing(error)) throw error; });
    }
    // The owner filename is unique. Only this exact dead owner may be unlinked;
    // removing the directory without recursion cannot evict a successor's owner.
    await unlink(file).catch((error: unknown) => { if (!isMissing(error)) throw error; });
  }
  await removeEmptyDirectory(path);
}

/** A long-running workflow lease must never be stolen merely because its owner is slow. */
export async function withWorkflowLease<T>(path: string, work: () => Promise<T>, retainUnconfirmedWriter = false,
  reclaimUnconfirmed?: (ownerPid: number) => Promise<boolean>): Promise<T> {
  const token = randomUUID();
  const owner = `owner-${process.pid}-${token}`;
  const staging = `${path}.${token}.staging`;
  await mkdir(staging);
  let acquired = false;
  let retain = false;
  try {
    const handle = await open(join(staging, owner), 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify({ ownerPid: process.pid, ...await captureProcessIdentity() }));
      await handle.sync();
    } finally { await handle.close(); }
    await clearDeadOwner(path, reclaimUnconfirmed);
    await rename(staging, path);
    acquired = true;
    return await (retainUnconfirmedWriter ? uncertainWriterLease.run(() => { retain = true; }, work) : work());
  } finally {
    const held = acquired ? path : staging;
    if (retain) {
      // Keep the actual checkout lease, not only the phase receipt, when the OS cannot confirm termination.
      const fence = await open(join(held, 'writer-unconfirmed'), 'wx', 0o600);
      try { await fence.sync(); } finally { await fence.close(); }
    } else {
      await unlink(join(held, owner)).catch((error: unknown) => { if (!isMissing(error)) throw error; });
      await removeEmptyDirectory(held);
    }
  }
}

export async function checkoutMutationLeasePath(checkout: string): Promise<string> {
  const identity = process.platform === 'win32' ? checkout.toLowerCase() : checkout;
  const parent = await stateDirectory(dirname(checkout));
  return join(parent, `.nightshift-engineer-${sha256(identity)}.lease`);
}

export async function lifecycleJournal(runtime: OmegaRuntime, roots: readonly string[], identity: string, handoff: string) {
  const file = getOmegaCheckpointFile(runtime);
  if (!file || runtime.checkpointer.durability !== 'sync') throw new Error('Checkpoint unavailable');
  const directory = await realpath(dirname(file));
  if (relative(directory, dirname(file))) throw new Error('Checkpoint redirected');
  for (const path of roots) {
    const root = await realpath(path);
    if (!relative(root, directory) || inside(root, directory)) throw new Error('Checkpoint inside target');
  }
  const safeLocation = async () => {
    if (relative(directory, await realpath(dirname(file)))) throw new Error('Checkpoint redirected');
    for (const path of [file, `${file}.checkpoints.jsonl`, `${file}.${process.pid}.tmp`]) {
      const entry = await lstat(path).catch((error: unknown) => { if (!isMissing(error)) throw error; });
      if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new Error('Checkpoint redirected');
    }
  };
  await safeLocation();
  const { app, checkpointer } = runtime;
  const thread = (phase: string) => `nightshift-pr-${sha256(identity)}-${phase}`;
  async function read(phase: string) {
    await safeLocation();
    const state = await app.getWorkflowState(thread(phase), { checkpointer });
    if (!state) return undefined;
    const stored = await checkpointer.store.get(state.runId);
    if (stored?.run.status !== 'succeeded') throw new Error('Checkpoint operation uncertain');
    const step = stored.run.steps.find(({ nodeId }) => nodeId === 'record');
    const content = object(object(step?.output)?.content);
    if (content?.phase !== phase || content.handoff !== handoff) throw new Error('Checkpoint operation uncertain');
    return content;
  }
  async function write(phase: string, metadata: JsonObject, fresh = false) {
    await safeLocation();
    const step = fresh ? `${phase}-${randomUUID()}` : phase;
    const data = { ...metadata, phase: step, handoff };
    const workflow = defineWorkflow({ id: 'nightshift-pr-lifecycle', name: 'NightShift PR lifecycle', steps: [
      toolStep('record', { name: 'nightshift_pr_receipt', description: 'Persist sanitized lifecycle metadata.',
        inputSchema: { type: 'object' }, execute: async () => data }),
    ] });
    const result = await app.runWorkflow(workflow, {}, { threadId: thread(step), checkpointer });
    if (result.status !== 'succeeded' || !await read(step)) throw new Error('Checkpoint unavailable');
  }
  async function lock<T>(name: 'lifecycle' | 'capacity', work: () => Promise<T>) {
    await safeLocation();
    const path = join(directory, name === 'capacity' ? 'nightshift-pr-capacity.lease' : `${thread(name)}.lease`);
    return withWorkflowLease(path, work);
  }
  async function lockCheckout<T>(checkout: string, work: () => Promise<T>) {
    await safeLocation();
    return withWorkflowLease(await checkoutMutationLeasePath(checkout), work, true);
  }
  return { read, write, lock, lockCheckout };
}
export type LifecycleJournal = Awaited<ReturnType<typeof lifecycleJournal>>;
