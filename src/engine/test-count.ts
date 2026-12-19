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

export function extractExecutedTestCount(testOutput: string): number | null {
  let result: number | null = null;
  let mochaPassing: number | null = null;
  for (const raw of stripVTControlCharacters(testOutput).split('\n')) {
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
  return result;
}
