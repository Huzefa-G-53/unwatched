// Spec reporter output as captured by a non-interactive npm/NYC invocation.
export function mochaSpecOutput(elapsed: number, slow: number | null, application = 42, coverage = '90', title = 'it preserves the limit'): string {
  return [
    '',
    '> widget@1.0.0 test',
    '> nyc mocha',
    '', '',
    '  widget API',
    `    application observed limit ${application} at 40ms`,
    `    ✓ ${title}`,
    '    nested suite',
    `      ✓ it responds${slow === null ? '' : ` (${slow}ms)`}`,
    '', '',
    `  2 passing (${elapsed}ms)`,
    '',
    '----------|---------|----------|---------|---------|-------------------',
    'File      | % Stmts | % Branch | % Funcs | % Lines | Uncovered Line #s',
    '----------|---------|----------|---------|---------|-------------------',
    `All files |      ${coverage} |      100 |     100 |      90 |`,
    ' index.js |      90 |      100 |     100 |      90 | 14',
    '----------|---------|----------|---------|---------|-------------------',
    '',
  ].join('\n');
}
