import { runCommand, sanitizeChildEnv } from './process-runner.js';
import type { ProcessResult } from './process-runner.js';

export type CommandArgs = readonly [file: string, ...args: string[]];

/** Quotes group literal text; there is no shell expansion or backslash escaping. */
export function parseTestCommand(command: string): CommandArgs {
  if (/[\r\n\0]/.test(command)) throw new Error('Test command must be a single line');
  const argv: string[] = [];
  let token: string | undefined;
  for (const [part] of command.matchAll(/"[^"]*"|'[^']*'|[^\s'"]+|\s+|./g)) {
    if (/^\s/.test(part)) {
      if (token !== undefined) argv.push(token);
      token = undefined;
      continue;
    }
    token = (token ?? '') + literalPart(part);
  }
  if (token !== undefined) argv.push(token);
  const [file, ...args] = argv;
  if (!file?.trim() || file.startsWith('-')) throw new Error('Test command must name an executable');
  return [file, ...args];
}

function literalPart(part: string): string {
  if (part.startsWith('"') || part.startsWith("'")) {
    if (part.length < 2) throw new Error('Unclosed quote in test command');
    return part.slice(1, -1);
  }
  if (/[|&;<>`]|\$\(/.test(part)) throw new Error('Shell operators are not supported in test commands');
  return part;
}

export async function runStageCommand(cwd: string, [file, ...args]: CommandArgs, timeoutMs?: number): Promise<ProcessResult> {
  return runCommand(file, args, { cwd, env: sanitizeChildEnv(process.env), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}

export function passed(result: ProcessResult): boolean {
  return result.exitCode === 0 && !result.timedOut;
}
