import { stripVTControlCharacters } from 'node:util';

function runnerTotal(line: string): number | null {
  const summary = /^Tests(?::|\s)/.exec(line);
  if (!summary) return null;
  const totals = line.slice(summary[0].length).trim();
  if (totals === 'no tests') return 0;
  let count = 0;
  let recognized = false;
  for (const part of totals.split(/[,|]/)) {
    const match = /^(\d+)\s+(passed|failed|expected fail|skipped|pending|todo)\b/.exec(part.trim());
    if (!match) continue;
    recognized = true;
    if (match[2] === 'passed' || match[2] === 'failed' || match[2] === 'expected fail') count += Number(match[1]);
  }
  return recognized && Number.isSafeInteger(count) ? count : null;
}

function nodeSummary(lines: string[]): number | null {
  let totals = new Map<string, number>();
  for (const raw of lines) {
    const row = /^(?:#|ℹ) (tests|pass|fail|cancelled|skipped|todo) (\d+)$/.exec(raw.trimEnd());
    const key = row?.[1];
    if (!key) continue;
    if (key === 'tests') totals = new Map();
    totals.set(key, Number(row[2]));
  }
  const passed = totals.get('pass');
  const failed = totals.get('fail');
  if (passed === undefined || failed === undefined) return null;
  const executed = passed + failed;
  const total = [...totals].filter(([key]) => key !== 'tests').reduce((count, [, value]) => count + value, 0);
  return Number.isSafeInteger(executed) && total === totals.get('tests') ? executed : null;
}

export function extractExecutedTestCount(testOutput: string): number | null {
  let result: number | null = null;
  let mochaPassing: number | null = null;
  const lines = stripVTControlCharacters(testOutput).split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const mocha = /^(\d+) (passing|failing|pending)(?: \(|$)/.exec(line);
    if (mocha) {
      const count = Number(mocha[1]);
      if (mocha[2] === 'passing') mochaPassing = count;
      const executed = (mochaPassing ?? 0) + (mocha[2] === 'failing' ? count : 0);
      if (Number.isSafeInteger(executed)) result = executed;
    } else {
      mochaPassing = null;
      result = runnerTotal(line) ?? result;
    }
  }
  return result ?? nodeSummary(lines);
}
