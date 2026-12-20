import { FileWorkflowRunStore } from '@future-agi/omega-core';
import { assertStateContainsNoCredentials, checkStoreFiles } from './state-files.js';

type Args<K extends keyof FileWorkflowRunStore> = Parameters<FileWorkflowRunStore[K]>;

/** Keep the Omega file format, indexing, locking and checkpoint behavior. */
export class CheckedOmegaRunStore extends FileWorkflowRunStore {
  constructor(private readonly checkpoint: string, private readonly apiKey?: string) { super(checkpoint); }

  async check(): Promise<void> {
    await checkStoreFiles(this.checkpoint, [`${this.checkpoint}.checkpoints.jsonl`, `${this.checkpoint}.${process.pid}.tmp`]);
  }

  private payload(value: unknown): void { assertStateContainsNoCredentials(JSON.stringify(value), [this.apiKey]); }

  override async save(...args: Args<'save'>) { await this.check(); this.payload(args[0]); return super.save(...args); }
  override async get(...args: Args<'get'>) { await this.check(); return super.get(...args); }
  override async list(...args: Args<'list'>) { await this.check(); return super.list(...args); }
  override async listOrdered(...args: Args<'listOrdered'>) { await this.check(); return super.listOrdered(...args); }
  override async listByThread(...args: Args<'listByThread'>) { await this.check(); return super.listByThread(...args); }
  override async deleteByThread(...args: Args<'deleteByThread'>) { await this.check(); return super.deleteByThread(...args); }
  override async pruneThread(...args: Args<'pruneThread'>) { await this.check(); return super.pruneThread(...args); }
  override async findByMetadata(...args: Args<'findByMetadata'>) { await this.check(); return super.findByMetadata(...args); }
  override async listWaitingExpiryCandidates(...args: Args<'listWaitingExpiryCandidates'>) { await this.check(); return super.listWaitingExpiryCandidates(...args); }
  override async appendCheckpoint(...args: Args<'appendCheckpoint'>) { await this.check(); this.payload(args[0]); return super.appendCheckpoint(...args); }
  override async saveIf(...[id, build]: Args<'saveIf'>) {
    await this.check();
    return super.saveIf(id, current => {
      const update = build(current);
      if (update) this.payload(update);
      return update;
    });
  }
}
