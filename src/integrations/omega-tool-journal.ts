import { readFile } from 'node:fs/promises';
import {
  filterOmegaDurableTaskJournalRecords, isOmegaDurableTaskJournalRecord, mergeOmegaDurableTaskJournalRecord,
  normalizeOmegaDurableTaskJournalRecord, withFileStoreLock,
} from '@future-agi/omega-core';
import type {
  OmegaDurableTaskJournalFilter, OmegaDurableTaskJournalRecord, OmegaDurableTaskJournalRecordInput, OmegaDurableTaskJournalStore,
} from '@future-agi/omega-core';
import { assertStateContainsNoCredentials, atomicStateWrite, checkStoreFiles, stateFile } from './state-files.js';

export class AtomicOmegaToolJournal implements OmegaDurableTaskJournalStore {
  constructor(private readonly file: string, private readonly apiKey?: string) {}

  private async read(): Promise<OmegaDurableTaskJournalRecord[]> {
    await checkStoreFiles(this.file);
    if (!await stateFile(this.file)) return [];
    const raw: unknown = JSON.parse(await readFile(this.file, 'utf8'));
    if (!Array.isArray(raw) || !raw.every(isOmegaDurableTaskJournalRecord)) throw new Error('Invalid Omega tool journal');
    const records = raw.map(record => normalizeOmegaDurableTaskJournalRecord(record));
    if (new Set(records.map(record => record.idempotencyKey)).size !== records.length) throw new Error('Duplicate Omega tool receipt');
    return records;
  }

  async save(input: OmegaDurableTaskJournalRecordInput | OmegaDurableTaskJournalRecord): Promise<OmegaDurableTaskJournalRecord> {
    const next = normalizeOmegaDurableTaskJournalRecord(input);
    // NightShift's app runs workflow tools, not agent tools. Agent prompts run separately with memory disabled.
    if (next.stepKind !== 'activity' || !next.stepId.startsWith('tool-node-')) throw new Error('Only workflow receipts may be journaled');
    await checkStoreFiles(this.file);
    return withFileStoreLock(this.file, 'NightShift tool journal', async () => {
      const records = await this.read();
      const index = records.findIndex(({ idempotencyKey }) => idempotencyKey === next.idempotencyKey);
      const record = mergeOmegaDurableTaskJournalRecord(records[index], next);
      if (index < 0) records.push(record);
      else records[index] = record;
      const text = JSON.stringify(records);
      assertStateContainsNoCredentials(text, [this.apiKey]);
      await atomicStateWrite(this.file, text);
      return record;
    });
  }

  async get(key: string): Promise<OmegaDurableTaskJournalRecord | undefined> {
    return (await this.read()).find(({ idempotencyKey }) => idempotencyKey === key);
  }

  async list(filter?: OmegaDurableTaskJournalFilter): Promise<OmegaDurableTaskJournalRecord[]> {
    return filterOmegaDurableTaskJournalRecords(await this.read(), filter);
  }
}
