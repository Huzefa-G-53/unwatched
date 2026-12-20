import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';

function replacePath(output: string, path: string): string {
  let end = path.length;
  while (path[end - 1] === '/' || path[end - 1] === '\\') end -= 1;
  const prefix = path.slice(0, end);
  if (!prefix) return output;
  const pattern = prefix.split(/[\\/]/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[/\\\\]');
  const flags = /^(?:[a-z]:|\\\\)/i.test(prefix) ? 'gi' : 'g';
  return output.replace(new RegExp(`${pattern}(?=$|[/\\\\\\s:'"),?#])`, flags), '<WORKDIR>');
}

export function normalizeOutput(raw: string, worktreePath?: string): string {
  let output = stripVTControlCharacters(raw).replaceAll('\r\n', '\n');
  if (worktreePath) output = replacePath(output, worktreePath);
  return replacePath(output, tmpdir())
    .replace(/\b\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:[Zz]|[+-]\d{2}:?\d{2})\b/g, '<TIMESTAMP>')
    .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, '<UUID>')
    .replace(/(?<![\w.-])(localhost|127\.0\.0\.1):(\d{1,5})(?![\w.-])/gi,
      (original: string, host: string, port: string) => Number(port) <= 65535 ? `${host}:<PORT>` : original)
    .replace(/(?<![\w.])\d+(?:\.\d+)?(?:ms|s)\b/g, '<DURATION>');
}

export interface NormalizedDiff { identical: boolean; summary: string }

function changedRegion(before: string[], after: string[]): [string[], string[]] {
  let start = 0;
  const shared = Math.min(before.length, after.length);
  while (start < shared && before[start] === after[start]) start += 1;
  let suffix = 0;
  while (suffix < shared - start && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix += 1;
  return [before.slice(start, before.length - suffix), after.slice(start, after.length - suffix)];
}

// Bound the longest-common-subsequence table for large captured outputs.
function lineChanges(before: string[], after: string[]): [string[], string[]] {
  const [left, right] = changedRegion(before, after);
  const width = right.length + 1;
  const cells = (left.length + 1) * width;
  if (!left.length || !right.length || cells > 250_000) return [left, right];
  const table = new Uint32Array(cells);
  const score = (row: number, column: number): number => table[row * width + column] ?? 0;
  for (let row = left.length - 1; row >= 0; row -= 1) {
    for (let column = right.length - 1; column >= 0; column -= 1) {
      table[row * width + column] = left[row] === right[column]
        ? 1 + score(row + 1, column + 1)
        : Math.max(score(row + 1, column), score(row, column + 1));
    }
  }
  return reconstructChanges(left, right, score);
}

function reconstructChanges(left: string[], right: string[], score: (row: number, column: number) => number): [string[], string[]] {
  const removed: string[] = [];
  const added: string[] = [];
  let row = 0;
  let column = 0;
  while (row < left.length && column < right.length) {
    if (left[row] === right[column]) {
      row += 1;
      column += 1;
    } else if (score(row + 1, column) >= score(row, column + 1)) {
      removed.push(left[row++] ?? '');
    } else {
      added.push(right[column++] ?? '');
    }
  }
  return [removed.concat(left.slice(row)), added.concat(right.slice(column))];
}

export function computeNormalizedDiff(baseline: string, candidate: string, maxLines = 20): NormalizedDiff {
  if (!Number.isSafeInteger(maxLines) || maxLines < 0) throw new RangeError('maxLines must be a non-negative integer');
  if (baseline === candidate) return { identical: true, summary: 'No normalized output changes' };
  const lines = (value: string): string[] => value === '' ? [] : value.split('\n');
  const [removed, added] = lineChanges(lines(baseline), lines(candidate));
  const removedLimit = Math.max(Math.ceil(maxLines / 2), maxLines - added.length);
  const excerpt = removed.slice(0, removedLimit).map((line) => `- ${line.slice(0, 300)}`);
  excerpt.push(...added.slice(0, maxLines - excerpt.length).map((line) => `+ ${line.slice(0, 300)}`));
  const omitted = removed.length + added.length - excerpt.length;
  return { identical: false, summary: [
    `Changed region: -${removed.length} +${added.length} lines`, ...excerpt,
    ...(omitted ? [`… ${omitted} more line(s)`] : []),
  ].join('\n') };
}
