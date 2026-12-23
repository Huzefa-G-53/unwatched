import { AsyncLocalStorage } from 'node:async_hooks';
import { boundedRead, candidateBudget, combineSignals } from '../execution-budget.js';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ChatCompletionsCompatibleProvider, createWorkflowCheckpointer } from '@future-agi/omega-core';
import { FileMemoryStore } from '@future-agi/omega-memory';
import { createOmega, runAgent } from '@future-agi/omega-sdk';
import type { AppConfig } from '../config/loader.js';
import { requireSafeTls } from '../config/tls-policy.js';
import { httpUrl } from '../contracts/validation.js';
import { analystModelObservation, observeAnalystFetch, runObservedAnalystModel } from './analyst-model-observation.js';
import { AtomicOmegaToolJournal } from './omega-tool-journal.js';
import { CheckedOmegaRunStore } from './omega-checkpoints.js';
import { checkStoreFiles, stateDirectory } from './state-files.js';

export { FileMemoryStore };

type OmegaConfig = Pick<AppConfig, 'omegaStateDir' | 'nightshiftLlmBaseUrl' | 'nightshiftLlmModel' | 'nightshiftLlmApiKey'>;
const PROVIDER_ID = 'nightshift-llm';
const LIVE_TIMEOUT_MS = 20_000;
const LIVE_PROMPT = 'Reply with exactly: OK';

const noRedirectFetch: typeof fetch = async (input, init) => {
  requireSafeTls();
  return observeAnalystFetch(() => fetch(input, { ...init, redirect: 'error' }));
};

async function ensureWritable(directory: string): Promise<void> {
  await stateDirectory(directory, true);
  const probe = await mkdtemp(join(directory, '.write-check-'));
  await rmdir(probe);
}

function configureProvider({ nightshiftLlmBaseUrl, nightshiftLlmModel, nightshiftLlmApiKey }: OmegaConfig) {
  if (!nightshiftLlmBaseUrl || !nightshiftLlmModel?.trim() || !nightshiftLlmApiKey?.trim()) return undefined;
  return new ChatCompletionsCompatibleProvider({
    id: PROVIDER_ID, model: nightshiftLlmModel, baseUrl: httpUrl(nightshiftLlmBaseUrl, 'NIGHTSHIFT_LLM_BASE_URL'),
    apiKey: nightshiftLlmApiKey, fetch: noRedirectFetch, thinkingOnlyReask: false,
  });
}

const runtimeDetails = new WeakMap<object, { checkpointFile: string; apiKey: string | undefined; journal: AtomicOmegaToolJournal }>();

export async function createOmegaRuntime(config: OmegaConfig) {
  try {
    const checkpoints = join(config.omegaStateDir, 'checkpoints');
    const memoryPath = join(config.omegaStateDir, 'memory');
    await ensureWritable(config.omegaStateDir);
    await ensureWritable(checkpoints);
    await ensureWritable(memoryPath);
    const memoryFile = join(memoryPath, 'store.json');
    const checkpointFile = resolve(checkpoints, 'runs.json');
    const journalFile = `${checkpointFile}.tool-journal.json`;
    await checkStoreFiles(memoryFile, [`${memoryFile}.${process.pid}.tmp`, `${memoryFile}.reads.jsonl`, `${memoryFile}.key`]);
    await checkStoreFiles(journalFile);
    const memory = new FileMemoryStore(memoryFile);
    const store = new CheckedOmegaRunStore(checkpointFile, config.nightshiftLlmApiKey);
    await store.check();
    const checkpointer = createWorkflowCheckpointer({ store, durability: 'sync' });
    const provider = configureProvider(config);
    const journal = new AtomicOmegaToolJournal(journalFile, config.nightshiftLlmApiKey);
    const app = createOmega({ memory, providers: provider ? [provider] : [], askAgents: false,
      journal: { store: journal, runId: 'nightshift-workflows' } });
    runtimeDetails.set(checkpointer, { checkpointFile, apiKey: config.nightshiftLlmApiKey, journal });
    return { app, provider, memory, checkpointer };
  } catch {
    throw new Error('Could not initialize Omega runtime or write its state directories');
  }
}

export type OmegaRuntime = Awaited<ReturnType<typeof createOmegaRuntime>>;

export function getOmegaCheckpointFile(runtime: OmegaRuntime): string | undefined {
  return runtimeDetails.get(runtime.checkpointer)?.checkpointFile;
}

export function getOmegaToolJournal(runtime: OmegaRuntime): AtomicOmegaToolJournal | undefined {
  return runtimeDetails.get(runtime.checkpointer)?.journal;
}

export function redactOmegaCredential(runtime: OmegaRuntime, text: string): string {
  const apiKey = runtimeDetails.get(runtime.checkpointer)?.apiKey;
  return apiKey ? text.replaceAll(apiKey, '[REDACTED]') : text;
}
export type OmegaPromptRunner = (
  agent: Parameters<typeof runAgent>[0], prompt: string, options: NonNullable<Parameters<typeof runAgent>[2]>,
) => Promise<Pick<Awaited<ReturnType<typeof runAgent>>, 'content'> & Partial<Pick<Awaited<ReturnType<typeof runAgent>>, 'usage'>>>;

export interface TokenUsage { promptTokens: number; completionTokens: number; totalTokens: number }
export const omegaUsageObserver = new AsyncLocalStorage<(usage: TokenUsage) => void>();

export function addTokenUsage(left: TokenUsage | null, right: TokenUsage | null): TokenUsage | null {
  if (!left || !right) return left ?? right;
  return { promptTokens: left.promptTokens + right.promptTokens, completionTokens: left.completionTokens + right.completionTokens,
    totalTokens: left.totalTokens + right.totalTokens };
}

export async function measureOmegaUsage<T>(work: () => Promise<T>) {
  let tokenUsage: TokenUsage | null = null;
  const value = await omegaUsageObserver.run(usage => { tokenUsage = addTokenUsage(tokenUsage, usage); }, work);
  return { value, tokenUsage: tokenUsage as TokenUsage | null };
}

export function parseTokenUsage(value: unknown): TokenUsage | null {
  if (!value || typeof value !== 'object') return null;
  const { promptTokens, completionTokens, totalTokens } = value as Partial<TokenUsage>;
  const valid = (count: unknown): count is number => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
  return valid(promptTokens) && valid(completionTokens) && valid(totalTokens) ? { promptTokens, completionTokens, totalTokens } : null;
}

export interface OmegaPromptOptions {
  runtime: OmegaRuntime;
  name: string;
  instructions: string;
  prompt: string;
  maxTurns?: number;
  signal?: AbortSignal;
  runner?: OmegaPromptRunner;
}

export async function runOmegaPrompt(options: OmegaPromptOptions): Promise<string> {
  const { runtime, name, instructions, prompt, maxTurns, runner = runAgent } = options;
  const budget = candidateBudget.getStore();
  budget?.checkpoint();
  const signal = combineSignals(options.signal, budget?.signal);
  const { provider } = runtime;
  const observation = name === 'MigrationAnalyst' ? analystModelObservation.getStore() : undefined;
  if (!provider) {
    if (observation) observation.failure = { failureClass: 'PROVIDER_NOT_CONFIGURED', responseReceived: false };
    throw new Error('OpenAI-compatible LLM endpoint is not configured');
  }
  const work = () => runner({ name, instructions, model: provider.id, memory: false }, prompt, {
    providers: [provider], askAgents: false,
    // Analyst retries are counted and gated inside the checkpointed tool, not by Omega's default retry loop.
    ...(observation ? { modelRetry: false } : {}),
    ...(maxTurns === undefined ? {} : { maxTurns, maxModelCalls: maxTurns, onTurnLimit: 'error' }),
    ...(signal ? { run: { signal } } : {}),
  });
  let result: Awaited<ReturnType<OmegaPromptRunner>>;
  try {
    // The agent has no tools, delegation, or memory. Ignore late provider replies and usage.
    result = observation ? await runObservedAnalystModel(work, signal, observation) : signal ? await boundedRead(signal, work) : await work();
    budget?.checkpoint();
  } catch {
    throw new Error(signal?.aborted ? 'Omega prompt timed out or was cancelled' : 'Omega prompt failed');
  }
  if (typeof result.content !== 'string') throw new Error('Omega prompt did not return plain text');
  const usage = result.usage && parseTokenUsage({ promptTokens: result.usage.inputTokens, completionTokens: result.usage.outputTokens,
    totalTokens: result.usage.totalTokens });
  if (usage) omegaUsageObserver.getStore()?.(usage);
  return result.content;
}

export interface OmegaHealthOptions {
  live?: boolean;
  runner?: OmegaPromptRunner;
}

type OmegaHealth = { status: 'pass' | 'warn' | 'fail'; detail: string };

export async function checkOmegaHealth(config: OmegaConfig, { live = false, runner }: OmegaHealthOptions = {}): Promise<OmegaHealth> {
  let runtime: OmegaRuntime;
  try {
    runtime = await createOmegaRuntime(config);
  } catch {
    return { status: 'fail', detail: 'Omega runtime or state directories could not be initialized' };
  }
  if (!runtime.provider) {
    return { status: live ? 'fail' : 'warn', detail: 'State directories are writable; OpenAI-compatible LLM endpoint settings are incomplete' };
  }
  if (!live) return { status: 'pass', detail: 'Runtime initialized and state directories are writable; no request sent' };
  const signal = AbortSignal.timeout(LIVE_TIMEOUT_MS);
  try {
    const reply = await runOmegaPrompt({
      runtime, name: 'Doctor', instructions: 'Answer the connectivity check.', prompt: LIVE_PROMPT,
      maxTurns: 1, signal, ...(runner ? { runner } : {}),
    });
    return reply.trim() === 'OK'
      ? { status: 'pass', detail: 'OpenAI-compatible LLM endpoint replied OK' }
      : { status: 'fail', detail: 'OpenAI-compatible LLM endpoint did not return the expected reply' };
  } catch {
    return { status: 'fail', detail: signal.aborted ? 'OpenAI-compatible LLM endpoint request timed out' : 'OpenAI-compatible LLM endpoint request failed' };
  }
}
