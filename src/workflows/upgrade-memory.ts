import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { withFileStoreLock } from '@future-agi/omega-core';
import { createMemoryRecord } from '@future-agi/omega-memory';
import { join } from 'node:path';
import { isCommit, object } from '../agents/analyst-safety.js';
import { upgradeDifference, upgradeKey } from '../engine/upgrade-identity.js';
import { FileMemoryStore } from '../integrations/omega-runtime.js';
import { assertStateContainsNoCredentials, atomicStateWrite, checkStoreFiles, stateDirectory, stateFile } from '../integrations/state-files.js';

export const memoryStatuses = ['PROMOTED_READY', 'DEFERRED', 'INSTALL_FAIL', 'REPAIR_FAILED', 'CHEAT_ABORT', 'KEPT_DRAFT_SONAR_FAILED',
  'KEPT_DRAFT_SONAR_TIMEOUT', 'KEPT_DRAFT_REVIEW_REJECTED', 'KEPT_DRAFT_HEAD_DRIFT', 'CLEAN_UPGRADE', 'REPAIRED'] as const;
export type UpgradeMemoryStatus = (typeof memoryStatuses)[number];
export const diagnosisCategories = ['BREAKING_API', 'TRANSITIVE_CONFLICT', 'ENVIRONMENT_OR_TOOLING', 'TEST_FLAKE', 'REPAIR_EXHAUSTED', 'UNKNOWN'] as const;
export interface UpgradeMemoryIdentity {
  repoKey: string;
  idempotencyKey: string;
  packageName: string;
  currentVersion: string;
  targetVersion: string;
}
export interface UpgradeMemoryOptions {
  store?: Pick<FileMemoryStore, 'list' | 'put'>;
  root?: string;
  now?: () => number;
  cooldownMs?: number;
}
export interface UpgradeMemoryRecord extends UpgradeMemoryIdentity {
  baseRef: string;
  status: UpgradeMemoryStatus;
  rootCauseCategory?: (typeof diagnosisCategories)[number];
  conciseReason?: string;
  prUrl?: string;
  recordedAt: string;
}
export interface UpgradeMemoryCheck {
  shouldSkip: boolean;
  reason?: string;
  previousStatus?: UpgradeMemoryStatus;
  recordedAt?: string;
  previousPrUrl?: string;
}

function identity(input: UpgradeMemoryIdentity): UpgradeMemoryIdentity {
  const { repoKey, idempotencyKey, packageName, currentVersion, targetVersion } = input;
  if (typeof repoKey !== 'string' || repoKey.length > 120 || typeof packageName !== 'string' ||
    !upgradeDifference(currentVersion, targetVersion) || idempotencyKey !== upgradeKey(repoKey, packageName, targetVersion)) throw new Error('Invalid upgrade memory identity');
  return { repoKey, idempotencyKey, packageName, currentVersion, targetVersion };
}

export function validatedPrUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 350) return undefined;
  const url = URL.parse(value);
  if (url?.origin !== 'https://github.com' || url.href !== value || url.username || url.password || url.search || url.hash) return undefined;
  return /^\/[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+\/pull\/[1-9][0-9]{0,14}$/.test(url.pathname) ? value : undefined;
}

export function canonicalTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function record(value: unknown, key: UpgradeMemoryIdentity): UpgradeMemoryRecord {
  const data = object(value);
  const status = memoryStatuses.find(v => v === data?.status);
  const rootCauseCategory = diagnosisCategories.find(v => v === data?.rootCauseCategory);
  const prUrl = validatedPrUrl(data?.prUrl);
  const reason = data?.conciseReason;
  if (!data || !status || !isCommit(data.baseRef) || !canonicalTimestamp(data.recordedAt) ||
    Object.entries(key).some(([field, v]) => data[field] !== v)) throw new Error('Invalid upgrade memory record');
  if ((data.rootCauseCategory !== undefined && !rootCauseCategory) || (data.prUrl !== undefined && !prUrl) ||
    (reason !== undefined && (typeof reason !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(reason)))) throw new Error('Invalid upgrade memory metadata');
  const result = { ...key, status, baseRef: data.baseRef, recordedAt: data.recordedAt,
    ...(rootCauseCategory ? { rootCauseCategory } : {}), ...(prUrl ? { prUrl } : {}),
    ...(typeof reason === 'string' ? { conciseReason: reason } : {}) };
  assertStateContainsNoCredentials(JSON.stringify(result));
  return result;
}

type UpgradeStore = NonNullable<UpgradeMemoryOptions['store']>;

// Omega 1.4.2's FileMemoryStore.put acquires a symlink lock, which needs extra privileges on Windows.
// This dedicated file uses Omega's supported records-only document and directory lock instead.
function windowsMemory(file: string, store: FileMemoryStore): UpgradeStore {
  async function read() {
    await checkStoreFiles(file);
    const records = await store.list('global');
    if (!await stateFile(file)) return records;
    const raw: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(raw) || raw.length !== records.length || raw.some((row: unknown, index) => object(row)?.id !== records[index]?.id)) {
      throw new Error('Unrecognized Windows upgrade memory document');
    }
    return records;
  }
  async function locked<T>(work: () => Promise<T>) {
    await checkStoreFiles(file);
    return withFileStoreLock(file, 'NightShift upgrade memory', work);
  }
  return { list: () => locked(read), put: input => locked(async () => {
      const records = await read();
      const previous = records.find(row => row.content === input.content && row.tags?.[0] === input.tags?.[0]);
      if (previous) return previous;
      const added = createMemoryRecord(input);
      await atomicStateWrite(file, JSON.stringify([...records, added]));
      return added;
    }) };
}

async function memory(options: UpgradeMemoryOptions): Promise<UpgradeStore> {
  if (options.store) return options.store;
  if (!options.root) throw new Error('Upgrade memory needs a state root');
  const file = join(await stateDirectory(options.root, true), 'upgrades.json');
  await checkStoreFiles(file, [`${file}.key`]);
  const windows = process.platform === 'win32';
  const store = new FileMemoryStore(file, { readLog: false, selector: null, embedder: null, ...(windows ? { encryption: false as const } : {}) });
  return windows ? windowsMemory(file, store) : store;
}

function tag(key: UpgradeMemoryIdentity): string {
  return `upgrade-${createHash('sha256').update(JSON.stringify(key)).digest('hex')}`;
}

export async function checkUpgradeMemory(input: UpgradeMemoryIdentity & UpgradeMemoryOptions): Promise<UpgradeMemoryCheck> {
  const key = identity(input);
  const now = (input.now ?? Date.now)();
  const cooldown = input.cooldownMs ?? 86_400_000;
  if (!Number.isFinite(now) || !Number.isFinite(cooldown) || cooldown < 0) throw new Error('Invalid upgrade memory clock or cooldown');
  let previous: UpgradeMemoryRecord | undefined;
  const identityTag = tag(key);
  for (const stored of await (await memory(input)).list('global')) {
    if (!stored.tags?.includes(identityTag)) continue;
    const entry = record(JSON.parse(stored.content) as unknown, key);
    if (entry.status === 'PROMOTED_READY') { previous = entry; break; }
    if (entry.status === 'CLEAN_UPGRADE' || entry.status === 'REPAIRED') continue;
    const time = Date.parse(entry.recordedAt);
    if (time <= now && now - time < cooldown && (!previous || previous.recordedAt < entry.recordedAt)) previous = entry;
  }
  if (!previous) return { shouldSkip: false };
  return { shouldSkip: true, reason: previous.status === 'PROMOTED_READY' ? 'ALREADY_PROMOTED' : 'COOLDOWN_ACTIVE',
    previousStatus: previous.status, recordedAt: previous.recordedAt, ...(previous.prUrl ? { previousPrUrl: previous.prUrl } : {}) };
}

export async function recordUpgradeMemory(input: Omit<UpgradeMemoryRecord, 'recordedAt'> & UpgradeMemoryOptions & { recordedAt?: string }): Promise<void> {
  const key = identity(input);
  const value = record({ ...input, recordedAt: input.recordedAt ?? new Date((input.now ?? Date.now)()).toISOString() }, key);
  await (await memory(input)).put({ scope: 'global', kind: 'episodic', importance: 1, content: JSON.stringify(value), tags: [tag(key)] }, { deduplicate: true });
}
