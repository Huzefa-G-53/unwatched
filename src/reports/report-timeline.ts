import { Journal, type RunEvent } from '../runs/journal.js';
import type { CrashRecovery, ShiftTimelineEvent } from './report-types.js';

const journalMessages: Record<RunEvent['type'], string> = {
  stub_completed: 'Stub finished; no migration ran',
  report_written: 'Run report written',
  discovery_started: 'Discovery started',
  discovery_completed: 'Discovery completed',
  discovery_partial: 'Discovery completed with gaps',
  doctor_completed: 'Environment checks completed',
};

export async function readShiftJournalTimeline(cwd: string, runIds: readonly string[]): Promise<ShiftTimelineEvent[]> {
  const timeline: ShiftTimelineEvent[] = [];
  for (const runId of new Set(runIds)) {
    for (const event of await Journal.open(cwd, runId).read()) {
      timeline.push({
        timestamp: event.timestamp, category: event.type, runId: event.runId,
        message: `${journalMessages[event.type]} (${event.repoCount} repos recorded)`,
      });
    }
  }
  return orderTimeline(timeline);
}

export function recoveryEvents(recoveries: readonly CrashRecovery[]): ShiftTimelineEvent[] {
  return recoveries.map(({ stoppedAt, resumedAt, resumedFromStep, runId }) => ({
    timestamp: resumedAt, category: 'Recovery', runId,
    message: `Resumed from ${resumedFromStep}; stopped at ${stoppedAt}.`,
  }));
}

// Fixed-width UTC milliseconds fit in seven bytes. Stable radix passes keep equal
// timestamps in input order and put events with invalid dates last.
export function orderTimeline(events: readonly ShiftTimelineEvent[]): ShiftTimelineEvent[] {
  let ordered = events.map(event => {
    const time = Date.parse(event.timestamp);
    const key = Number.isFinite(time) ? BigInt(time) + 8_640_000_000_000_000n : (1n << 56n) - 1n;
    return { event, key };
  });
  for (let shift = 0n; shift < 56n; shift += 8n) {
    const radix = Array.from({ length: 256 }, (): typeof ordered => []);
    for (const item of ordered) radix[Number((item.key >> shift) & 255n)]?.push(item);
    ordered = radix.flat();
  }
  return ordered.map(({ event }) => event);
}

export function utcClock(timestamp: string): string {
  const time = Date.parse(timestamp);
  return Number.isFinite(time) ? new Date(time).toISOString().split('T')[1]?.slice(0, 5) ?? 'Unknown time' : 'Unknown time';
}

export function displayTimestamp(timestamp: string): string {
  const time = Date.parse(timestamp);
  return Number.isFinite(time) ? new Date(time).toISOString() : `Unrecognized timestamp: ${timestamp}`;
}
