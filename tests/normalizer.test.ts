import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeNormalizedDiff, normalizeOutput, normalizeSuiteTiming } from '../src/engine/normalizer.js';

describe('normalizeOutput', () => {
  it('strips terminal escapes and normalizes Windows line endings', () => {
    const raw = '\u001B[31mFAIL\u001B[0m\r\n\u001B]8;;https://example.invalid\u0007link\u001B]8;;\u0007\r\n';
    expect(normalizeOutput(raw)).toBe('FAIL\nlink\n');
  });

  it('normalizes volatile values without discarding assertion differences', () => {
    const raw = '2025-01-02T03:04:05.123Z 2025-01-02T03:04:05+0530 73d53909-e66d-444c-9ccc-70fd880fc492';
    expect(normalizeOutput(`${raw} localhost:54321 127.0.0.1:54322 123ms 1.42s expected 41, got 42`)).toBe(
      '<TIMESTAMP> <TIMESTAMP> <UUID> localhost:<PORT> 127.0.0.1:<PORT> <DURATION> <DURATION> expected 41, got 42',
    );
    expect(normalizeOutput('release-1.2.3 timeout_ms=42 other.localhost:54321 localhost:99999')).toBe(
      'release-1.2.3 timeout_ms=42 other.localhost:54321 localhost:99999',
    );
  });

  it('replaces native temp and Windows worktree prefixes while retaining relative paths', () => {
    const file = join(tmpdir(), 'fixture', 'probe.js');
    expect(normalizeOutput(`${file} D:/Agent/[Work Tree]/source.ts d:\\AGENT\\[work tree]\\source.ts`, 'D:\\Agent\\[Work Tree]')).toBe(
      `<WORKDIR>${file.slice(tmpdir().replace(/[\\/]+$/, '').length)} <WORKDIR>/source.ts <WORKDIR>\\source.ts`,
    );
    expect(normalizeOutput('/home/repo-other/source.ts /home/repo/source.ts:42', '/home/repo')).toBe(
      '/home/repo-other/source.ts <WORKDIR>/source.ts:42',
    );
  });
});

it('trims mixed trailing separators without masking sibling paths', () => {
  expect(normalizeOutput('C:/repo/file.ts C:/repository/file.ts', 'C:\\repo/\\')).toBe(
    '<WORKDIR>/file.ts C:/repository/file.ts',
  );
  expect(normalizeOutput('/external/file.ts', '/\\/')).toBe('/external/file.ts');
});

describe('computeNormalizedDiff', () => {
  it('reports identical, added and removed lines and omits matching boundaries', () => {
    expect(computeNormalizedDiff('same\n', 'same\n').identical).toBe(true);
    expect(computeNormalizedDiff('common\nold\nend', 'common\nnew\nsecond\nend')).toEqual({
      identical: false, summary: 'Changed region: -1 +2 lines\n- old\n+ new\n+ second',
    });
  });

  it('keeps common lines between separated changes out of the excerpt', () => {
    const diff = computeNormalizedDiff('old\ncommon\nlast', 'new\ncommon\nother');
    expect(diff.summary).toBe('Changed region: -2 +2 lines\n- old\n- last\n+ new\n+ other');
  });

  it('caps the excerpt without changing the verdict', () => {
    const diff = computeNormalizedDiff('one\ntwo\nthree', 'four\nfive\nsix', 2);
    expect(diff).toEqual({ identical: false, summary: 'Changed region: -3 +3 lines\n- one\n+ four\n… 4 more line(s)' });
    expect(computeNormalizedDiff('', 'text', 0).summary).not.toContain('+ text');
    expect(() => computeNormalizedDiff('a', 'b', -1)).toThrow(RangeError);
  });
});

describe('normalizeSuiteTiming nyc coverage summary', () => {
  const summaryBlock = (statements: string, branches = '44.21% ( 478/1081 )') => [
    '=============================== Coverage summary ===============================',
    `Statements   : ${statements}`,
    `Branches     : ${branches}`,
    'Functions    : 54.97% ( 127/231 )',
    'Lines        : 58.33% ( 948/1625 )',
    '================================================================================',
  ].join('\n');

  it('normalizes nyc coverage summary numbers only after a passing Mocha footer', () => {
    const mocha = (elapsed: string, statements: string, mark = '✓') =>
      `  suite\n    ${mark} first case\n    ${mark} second case (45ms)\n\n  2 passing (${elapsed})\n\n${summaryBlock(statements)}\n`;
    expect(normalizeSuiteTiming(mocha('6s', '57.86% ( 964/1666 )'))).toBe(
      normalizeSuiteTiming(mocha('7s', '58.12% ( 968/1666 )')),
    );
    // Mocha 9 prints U+2714 heavy check mark on non-legacy terminals.
    expect(normalizeSuiteTiming(mocha('2s', '57.86% ( 964/1666 )', '✔'))).toBe(
      normalizeSuiteTiming(mocha('3s', '57.8% ( 963/1666 )', '✔')),
    );
    const standalone = `${summaryBlock('57.86% ( 964/1666 )')}\n`;
    expect(normalizeSuiteTiming(standalone)).toBe(standalone);
    const withPending = `  suite\n    ✓ first case\n\n  1 passing (30ms)\n  1 pending\n\n${summaryBlock('57.86% ( 964/1666 )')}\n`;
    expect(normalizeSuiteTiming(withPending)).toBe(withPending);
    const withTrailing = `${mocha('6s', '57.86% ( 964/1666 )')}trailing note\n`;
    expect(normalizeSuiteTiming(withTrailing)).toContain('57.86% ( 964/1666 )');
  });
});
