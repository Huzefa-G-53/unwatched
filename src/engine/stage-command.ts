import { randomUUID } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { isMochaProbeLauncher, normalizeMochaReceipt } from './mocha-probe.js';
import { npmInspectionEnv, npmRootContext, requireSafeNpm } from './npm-config.js';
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

export const localTestRunners = ['vitest', 'jest', 'mocha'] as const;
type LocalTestRunner = (typeof localTestRunners)[number];
export type TestRunner = LocalTestRunner | 'node-test' | 'unknown';

const runnerEntries = {
  vitest: ['node_modules/vitest/vitest.mjs'],
  jest: ['node_modules/jest/bin/jest.js'],
  mocha: ['node_modules/mocha/bin/mocha.js', 'node_modules/mocha/bin/mocha'],
  _mocha: ['node_modules/mocha/bin/_mocha'],
  'mocha-probe': ['node_modules/mocha/index.js'],
  nyc: ['node_modules/nyc/bin/nyc.js'],
} as const;
type LocalExecutable = keyof typeof runnerEntries;
type ScriptExecutable = Exclude<LocalExecutable, 'mocha-probe'>;

function localExecutable(file: string): ScriptExecutable | undefined {
  const path = file.replaceAll('\\', '/').replace(/^\.\/(?=node_modules\/)/, '');
  const name = path.replace(/^node_modules\/\.bin\//, '').replace(/\.cmd$/i, '');
  const bins = [...localTestRunners, '_mocha', 'nyc'] as const;
  return bins.find((bin) => bin === name || runnerEntries[bin].some((entry) => entry === path));
}

function npmLauncher(file: string): string {
  return basename(file.replaceAll('\\', '/')).toLowerCase().replace(/\.(?:cmd|exe)$/i, '');
}

export function npmScriptName([file, command, ...args]: CommandArgs): string | null | undefined {
  if (npmLauncher(file) !== 'npm') return undefined;
  const delimiter = args.indexOf('--');
  const npmArgs = delimiter < 0 ? args : args.slice(0, delimiter);
  if (command?.startsWith('-') || npmArgs.some(arg => arg.startsWith('-') && !disabledWorkspaceOption(arg))) return null;
  if (command === 'test' || command === 't' || command === 'tst') return 'test';
  if (command === 'run' || command === 'run-script' || command === 'rum' || command === 'urn') return npmArgs.find(arg => !disabledWorkspaceOption(arg)) ?? '';
  return undefined;
}

function disabledWorkspaceOption(arg: string): boolean {
  return arg === '--no-workspaces' || arg === '--workspaces=false';
}

export function npmDisablesWorkspaces([, ...args]: CommandArgs): boolean {
  const delimiter = args.indexOf('--');
  return (delimiter < 0 ? args : args.slice(0, delimiter)).some(disabledWorkspaceOption);
}

export const unsupportedNpmContext = 'Cannot verify a root npm script: workspace selection or npm configuration is unsupported';

export class UnsupportedNpmContext extends Error {
  constructor() { super(unsupportedNpmContext); }
}

/** Only unwrap recognized, local-only forms; don't ask npx to fetch a test runner. */
function runnerArgv([file, ...args]: CommandArgs): CommandArgs | undefined {
  const launcher = npmLauncher(file);
  if (launcher === 'npx' || (launcher === 'npm' && /^(?:exec?|x)$/i.test(args[0] ?? ''))) {
    if (launcher === 'npm') args.shift();
    while (args[0] && /^(?:--no-install|--yes(?:=false|=true)?|-y)$/.test(args[0])) args.shift();
    if (args[0] === '--') args.shift();
    const [command, ...rest] = args;
    return command && localExecutable(command) ? [command, ...rest] : undefined;
  }
  if (launcher === 'npm' && args[0]?.startsWith('-')) return undefined;
  return [file, ...args];
}

function nycCommandIndex(args: readonly string[]): number {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') return index + 1;
    if (arg && !arg.startsWith('-')) return index;
    if (!arg) return -1;
    if (/^--(?:reporter|report-dir|temp-dir|include|exclude|extension|require|cwd)$/.test(arg)) {
      if (!args[index + 1] || args[index + 1]?.startsWith('-')) return -1;
      index++;
    } else if (!/^--(?:(?:all|silent|clean|check-coverage)|[\w-]+=.+)$/.test(arg)) return -1;
  }
  return -1;
}

export function testRunnerForCommand(command: CommandArgs): TestRunner {
  const effective = runnerArgv(command);
  if (!effective) return 'unknown';
  const [file, ...args] = effective;
  const bin = localExecutable(file);
  if (bin === 'nyc') {
    const wrapped = args[nycCommandIndex(args)];
    const child = wrapped && localExecutable(wrapped);
    return child && child !== 'nyc' ? child === '_mocha' ? 'mocha' : child : 'unknown';
  }
  if (bin) return bin === '_mocha' ? 'mocha' : bin;
  if (/(?:^|[\\/])node(?:\.exe)?$/i.test(file)) {
    if (args.includes('--test')) return 'node-test';
    const script = args[0];
    if (script && /^(?:\.[\\/])?node_modules[\\/]/.test(script)) {
      const entry = localExecutable(script);
      if (entry && entry !== 'nyc') return entry === '_mocha' ? 'mocha' : entry;
    }
  }
  return 'unknown';
}

export async function localRunnerEntry(cwd: string, bin: LocalExecutable, requested?: string): Promise<string> {
  const modules = join(await realpath(cwd), 'node_modules');
  const entries = runnerEntries[bin];
  const explicit = requested?.replaceAll('\\', '/').replace(/^\.\//, '');
  for (const entry of explicit && entries.some((path) => path === explicit) ? [explicit] : entries) {
    try {
      const real = await realpath(join(cwd, entry));
      const rel = relative(modules, real);
      if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel) && (await lstat(real)).isFile()) return entry;
    } catch { /* Another supported version may use a different entry point. */ }
  }
  throw new Error(`Local ${bin} executable is unavailable`);
}

async function stageArgv(cwd: string, command: CommandArgs): Promise<CommandArgs> {
  const effective = runnerArgv(command);
  if (!effective) throw new Error('npm exec and npx require a supported local test runner');
  const [file, ...args] = effective;
  const bin = localExecutable(file);
  if (!bin) return command;
  const entry = await localRunnerEntry(cwd, bin, file);
  if (bin !== 'nyc') return [process.execPath, entry, ...args];
  const index = nycCommandIndex(args);
  const wrapped = args[index];
  const child = wrapped && localExecutable(wrapped);
  if (!child || child === 'nyc') throw new Error('Unsupported NYC test command');
  return [process.execPath, entry, ...args.slice(0, index), process.execPath, await localRunnerEntry(cwd, child, wrapped), ...args.slice(index + 1)];
}

import { ProcessTerminationUnconfirmed } from './process-tree.js';

export interface VerificationProcess {
  beforeSpawn?: () => Promise<void>;
  onSpawn?: NonNullable<import('./process-runner.js').ProcessOptions['onSpawn']>;
}

export async function runStageCommand(cwd: string, command: CommandArgs, timeoutMs?: number, contain: boolean | VerificationProcess = false): Promise<ProcessResult> {
  const script = npmScriptName(command);
  const npm = npmLauncher(command[0]) === 'npm';
  const registryInstall = npm && command[1] === 'ci';
  const env = npm ? npmInspectionEnv(process.env) : sanitizeChildEnv(process.env);
  const [file, ...args] = await stageArgv(cwd, command);
  if ((npmLauncher(file) === 'npm' && !script && !registryInstall) ||
    (script && !await npmRootContext(cwd, file, npmDisablesWorkspaces(command), env))) {
    throw new UnsupportedNpmContext();
  }
  // Bind npm to the verified package. A late workspace selector conflicts with this flag rather than selecting another script.
  if (script) args.unshift('--prefix', await realpath(cwd), '--global=false', '--workspaces=false');
  if (registryInstall) {
    await requireSafeNpm(cwd, env);
    args.unshift('--strict-ssl=true');
  }
  const receipt = isMochaProbeLauncher(command) && randomUUID();
  if (receipt) {
    await localRunnerEntry(cwd, 'mocha-probe');
    args.push(receipt);
  }
  const hooks = typeof contain === 'object' ? contain : undefined;
  if (hooks?.beforeSpawn) {
    // A failed ownership write is not a failed test. Never start an untracked writer.
    await hooks.beforeSpawn().catch(() => { throw new ProcessTerminationUnconfirmed(); });
  }
  const result = await runCommand(file, args, { cwd, env, ...(contain ? { onSpawn: hooks?.onSpawn ?? (async () => {}) } : {}), ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  return receipt ? { ...result, stdout: normalizeMochaReceipt(result.stdout, receipt) } : result;
}

export function passed(result: ProcessResult): boolean {
  return result.exitCode === 0 && !result.timedOut;
}
