import { tmpdir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import { extractExecutedTestCount } from './test-count.js';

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

// Normalize only reporter timing backed by a complete summary. Application text,
// counts, skip directives and stderr remain evidence.
function nodeSpecTiming(text: string): string {
  const footer = /^ℹ tests (\d+)\nℹ suites (\d+)\nℹ pass (\d+)\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms (\d+(?:\.\d+)?)\n*$/m.exec(text);
  if (!footer || footer.index + footer[0].length !== text.length || footer[1] !== footer[3] || Number(footer[1]) < 1) return text;
  const body = text.slice(0, footer.index);
  const resultTiming = /^(\s*✔ [^\r\n]+ \()\d+(?:\.\d+)?ms(\))$/gm;
  const expected = Number(footer[1]) + Number(footer[2]);
  if (!Number.isSafeInteger(expected) || [...body.matchAll(resultTiming)].length !== expected) return text;
  return body.replace(resultTiming, '$1<DURATION>$2') + footer[0].replace(/(ℹ duration_ms )\d+(?:\.\d+)?/, '$1<DURATION>');
}

const nycSummaryHeader = '=============================== Coverage summary ===============================';
const nycSummaryFooter = '================================================================================';
const nycSummaryRows = [
  /^(Statements   : )(?:\d+(?:\.\d+)?|Unknown)% \( \d+\/\d+ \)$/,
  /^(Branches     : )(?:\d+(?:\.\d+)?|Unknown)% \( \d+\/\d+ \)$/,
  /^(Functions    : )(?:\d+(?:\.\d+)?|Unknown)% \( \d+\/\d+ \)$/,
  /^(Lines        : )(?:\d+(?:\.\d+)?|Unknown)% \( \d+\/\d+ \)$/,
] as const;

function normalizeNycCoverageSummary(lines: string[], afterFooter: number): void {
  let start = afterFooter;
  while (start < lines.length && lines[start] === '') start += 1;
  if (start + 5 >= lines.length || lines[start] !== nycSummaryHeader || lines[start + 5] !== nycSummaryFooter) return;
  for (let i = start + 6; i < lines.length; i += 1) {
    if (lines[i] !== '') return;
  }
  const normalized: string[] = [];
  for (const [offset, pattern] of nycSummaryRows.entries()) {
    const match = pattern.exec(lines[start + 1 + offset] ?? '');
    if (!match?.[1]) return;
    normalized.push(`${match[1]}<COVERAGE>`);
  }
  lines.splice(start + 1, normalized.length, ...normalized);
}

function mochaSpecTiming(text: string): string {
  const lines = text.split('\n');
  const summary = /^  ([1-9]\d*) passing \((\d+(?:\.\d+)?)(?:ms|s|m)\)$/;
  const passingCase = /^ {4}(?: {2})*[✓✔√] \S/;
  const caseTiming = / \(\d+(?:\.\d+)?(?:ms|s|m)\)$/;
  let footer = -1;
  let cases = 0;
  for (const [index, line] of lines.entries()) {
    if (/^  \d+ (?:pending|failing)(?: |$)/.test(line)) return text;
    const match = summary.exec(line);
    if (match) {
      if (footer !== -1 || !Number.isSafeInteger(Number(match[1])) || cases !== Number(match[1]) || lines[index - 1] !== '') return text;
      footer = index;
    } else if (passingCase.test(line)) {
      if (footer !== -1) return text;
      cases++;
    }
  }
  if (footer === -1) return text;
  // Spec only prints per-case timing for slower cases; crossing that threshold
  // changes whether the suffix exists. Never rewrite lines outside the reporter rows.
  lines[footer] = lines[footer]!.replace(caseTiming, ' (<DURATION>)');
  for (let i = 0; i < footer; i++) {
    const line = lines[i]!;
    if (passingCase.test(line)) lines[i] = line.replace(caseTiming, '');
  }
  normalizeNycCoverageSummary(lines, footer + 1);
  return lines.join('\n');
}

export function normalizeSuiteTiming(stdout: string): string {
  const text = stripVTControlCharacters(stdout).replaceAll('\r\n', '\n');
  if (!/^TAP version 13$/m.test(text) || !/^1\.\.\d+$/m.test(text) || extractExecutedTestCount(text) === null) {
    const spec = nodeSpecTiming(text);
    return spec === text ? mochaSpecTiming(text) : spec;
  }
  return text.replace(/(^  +---\n)(  +duration_ms: )\d+(?:\.\d+)?(?=\n)/gm, '$1$2<DURATION>')
    .replace(/(^# todo \d+\n# duration_ms )\d+(?:\.\d+)?(?=\n*$)/m, '$1<DURATION>');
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
