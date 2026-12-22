import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, missingPublishingSettings } from './config/loader.js';
import { requireSafeTls, UnsafeTlsConfiguration } from './config/tls-policy.js';
import { discoverDependencies } from './engine/discovery.js';
import { parsePackageFilter } from './engine/upgrade-identity.js';
import { worktreeFailureMessages } from './engine/worktree-manager.js';
import { createOmegaRuntime } from './integrations/omega-runtime.js';
import { assertStateContainsNoCredentials, stateDirectory, stateEntry, stateFile } from './integrations/state-files.js';
import { resumeShiftRun, runShiftPass } from './workflows/shift-coordinator.js';
import type { ShiftOptions } from './workflows/shift-coordinator.js';
import { discoverShiftQueue } from './workflows/shift-discovery.js';
import { atomicStateWrite } from './integrations/state-files.js';
import { recoveryCandidate, shiftStateStore } from './workflows/shift-state.js';
import { generateShiftReport, prepareReportOutput, readOvernightManifest } from './workflows/shift-report.js';
import { isLegacyRunId } from './runs/journal.js';
import { createShiftLogger, trackShiftLogFailures, withShutdownSignal } from './runs/shift-logger.js';
import { parseShiftDuration, readOvernightPolicy, runOvernightShift } from './workflows/overnight-shift.js';

const configFlag = { config: { type: 'string' } } as const;
const outputFlag = { 'output-dir': { type: 'string' } } as const;
const localFlag = { 'local-only': { type: 'boolean' }, 'public-release-research': { type: 'boolean' } } as const;
const dryFlag = { 'dry-run': { type: 'boolean' } } as const;
const flags = {
  discover: { ...configFlag, ...dryFlag, json: { type: 'boolean' } },
  run: { ...configFlag, ...outputFlag, ...localFlag, ...dryFlag, 'max-candidates': { type: 'string' }, 'ignore-memory': { type: 'boolean' },
    duration: { type: 'string' }, interval: { type: 'string' }, 'log-file': { type: 'string' }, only: { type: 'string' } },
  resume: { ...configFlag, ...outputFlag, ...localFlag },
  report: { ...configFlag, ...outputFlag },
} as const;
type Command = keyof typeof flags;

function rawPath(value: string) {
  if (!value || value.split(/[/\\]/).includes('..')) throw new Error('Invalid path');
  return value;
}

async function configRoot(cwd: string, requested: string | undefined, dryRun: boolean) {
  if (requested === undefined) return { cwd: await stateDirectory(cwd) };
  const path = resolve(cwd, rawPath(requested));
  if ((await lstat(path)).isDirectory()) return { cwd: await stateDirectory(path) };
  const file = basename(path);
  if (file !== 'repos.json' && !(dryRun && file === 'repos.example.json')) throw new Error('Invalid config file');
  const root = await stateDirectory(dirname(path));
  if (!await stateFile(path)) throw new Error('Config file unavailable');
  return { cwd: root, file };
}

function maxCandidates(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[0-9]{1,16}$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) throw new Error('Invalid limit');
  return Number(value);
}

export async function dispatchShiftCli(args: string[], cwd: string, discover = discoverDependencies,
  pipelineOptions?: ShiftOptions['pipelineOptions']): Promise<string | undefined> {
  const [command, ...rest] = args;
  if (command !== 'discover' && command !== 'run' && command !== 'resume' && command !== 'report') return undefined;
  if (command === 'discover' && !rest.includes('--config') && rest.every(arg => arg === '--dry-run')) return undefined;
  try { return await runCommand(command, rest, cwd, discover, pipelineOptions); }
  catch (error) {
    if (error instanceof OvernightStopped || error instanceof ShiftCommandError || error instanceof UnsafeTlsConfiguration) throw error;
    if (command === 'resume' || command === 'report') throw new Error('Could not complete shift command. Saved run state or configuration is incompatible.');
    throw new Error('Could not complete shift command. Check arguments, runId, configuration, and saved run state.');
  }
}

class OvernightStopped extends Error {}
class ShiftCommandError extends Error {}

function runIdKind(runId: string) {
  if (isLegacyRunId(runId)) return 'legacy';
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(runId)) return 'modern';
  throw new ShiftCommandError('Invalid runId: expected a shift UUID or a legacy journal ID.');
}

async function modernStateKind(runsRoot: string, runId: string) {
  const directory = join(runsRoot, runId);
  if (!await stateEntry(runsRoot)) throw new ShiftCommandError('Saved shift not found.');
  await stateDirectory(runsRoot);
  if (!await stateEntry(directory)) throw new ShiftCommandError('Saved shift not found.');
  await stateDirectory(directory);
  const single = await stateFile(join(directory, 'shift.json'));
  const overnight = await stateFile(join(directory, 'overnight.json'));
  if (Boolean(single) === Boolean(overnight)) throw new ShiftCommandError('Saved shift state is incompatible.');
  return overnight ? 'overnight' : 'single';
}

async function resumeLogged(runId: string, options: ShiftOptions, outside: string[], secrets: readonly (string | undefined)[]) {
  const logging = await resumeLog(options.runsRoot ?? join(options.cwd, 'runs'), outside, secrets, runId, 1);
  const { event } = logging;
  await event('RESUME_STARTED');
  const result = await resumeShiftRun({ ...options, runId, event });
  await event('RESUME_COMPLETED', { status: result.state.status });
  return { ...result, logWarning: logging.warning() };
}

async function resumeLog(root: string, outside: string[], secrets: readonly (string | undefined)[], runId: string, pass: number) {
  const logger = await createShiftLogger(join(root, 'night-shift.log'), outside, secrets).catch(() => undefined);
  const failures = trackShiftLogFailures();
  return { event: failures.wrap(logger?.(runId, pass)),
    warning: () => failures.count() ? [`Shift log write failures: ${failures.count()}`] : [] };
}

type OvernightResult = Awaited<ReturnType<typeof runOvernightShift>>;

function overnightSummary(result: OvernightResult, secrets: readonly (string | undefined)[]) {
  const { runId, reason, logFailures, artifacts } = result;
  const summary = [`Run: ${runId}`, `Status: ${reason}`, ...(logFailures ? [`Shift log write failures: ${logFailures}`] : []),
    artifacts.markdown.path, artifacts.html.path, artifacts.json.path].join('\n');
  assertStateContainsNoCredentials(summary, secrets);
  if (reason === 'CIRCUIT_BREAKER' || reason === 'RECOVERY_REQUIRED') throw new OvernightStopped(summary);
  return summary;
}

async function resumeOvernight(runId: string, file: string, options: ShiftOptions, outside: string[], secrets: readonly (string | undefined)[],
  outputDir: string, report: (id: string) => Promise<string>) {
  const runsRoot = options.runsRoot ?? join(options.cwd, 'runs');
  const policy = await readOvernightPolicy(file);
  const initial = await readOvernightManifest(runId, file);
  const lastPass = async (passes: readonly string[]) => {
    const last = passes.at(-1);
    return last ? (await shiftStateStore(runsRoot, last, outside)).read() : undefined;
  };
  const checkMode = (savedLocalOnly: boolean | undefined) => {
    if (!options.localOnly || savedLocalOnly === true) return;
    throw new ShiftCommandError(savedLocalOnly === false ? 'Cannot resume a publishing shift with --local-only.'
      : 'Cannot verify local-only mode for this saved shift.');
  };
  if (options.localOnly) {
    const saved = policy ? undefined : await lastPass(initial.passes);
    checkMode(policy?.localOnly ?? (saved ? saved.mode === 'local-only' : undefined));
  }
  if (policy && (initial.stop === null || initial.stop === 'SHUTDOWN' || initial.stop === 'RECOVERY_REQUIRED')) {
    // Missing optional policy fields must remain absent for older bindings; current config defaults are not the saved policy.
    const { wipCap: _wipCap, maxRetries: _maxRetries, only: _only, maxCandidates: _maxCandidates, ...resumeOptions } = options;
    const resumed = await withShutdownSignal(signal => runOvernightShift({ ...resumeOptions, ...policy, secrets, signal, outputDir }, runId));
    return overnightSummary(resumed, secrets);
  }
  const store = await shiftStateStore(runsRoot, runId, outside);
  return store.lock(async () => {
    const manifest = await readOvernightManifest(runId, file);
    const state = await lastPass(manifest.passes);
    checkMode((await readOvernightPolicy(file))?.localOnly ?? (state ? state.mode === 'local-only' : undefined));
    await prepareReportOutput(outputDir, outside, true);
    const logging = await resumeLog(runsRoot, outside, secrets, runId, manifest.passes.length);
    const { event } = logging;
    await event('RESUME_STARTED');
    let reason = manifest.stop === 'CIRCUIT_BREAKER' || manifest.stop === 'RECOVERY_REQUIRED' ? manifest.stop : 'RESUMED';
    if (state?.status === 'RUNNING') {
      const resumed = await resumeShiftRun({ ...options, runId: state.runId, event, admitCandidate: () => false });
      if (resumed.state.queue.some(item => item.status === 'IN_PROGRESS')) reason = 'RECOVERY_REQUIRED';
      else if (reason === 'RECOVERY_REQUIRED') reason = 'RESUMED';
    }
    const uncertain = reason === 'RECOVERY_REQUIRED';
    if (state?.queue.some(item => item.status === 'IN_PROGRESS')) {
      const saved = JSON.parse(await readFile(file, 'utf8')) as object;
      await atomicStateWrite(file, JSON.stringify({ ...saved, updatedAt: new Date().toISOString(), stop: uncertain ? 'RECOVERY_REQUIRED' : 'SHUTDOWN' }));
    }
    const status = [`Run: ${runId}`, `Status: ${reason}`];
    await event('RESUME_COMPLETED', { uncertain });
    const result = await report(runId).catch(() => undefined);
    if (result === undefined) {
      await event('REPORT_FAILED', { resumed: true });
      const retry = `Morning Report was not refreshed. Check the output directory or retry with report ${runId} --output-dir <writable-directory>.`;
      const message = [...status, ...logging.warning(), retry].join('\n');
      assertStateContainsNoCredentials(message, secrets);
      throw new OvernightStopped(message);
    }
    await event('REPORT_WRITTEN', { resumed: true });
    const summary = [...status, ...logging.warning(), result].join('\n');
    assertStateContainsNoCredentials(summary, secrets);
    if (reason === 'CIRCUIT_BREAKER' || uncertain) throw new OvernightStopped(summary);
    return summary;
  });
}

async function runCommand(command: Command, args: string[], cwd: string, discover: typeof discoverDependencies,
  pipelineOptions: ShiftOptions['pipelineOptions']) {
  const { values: parsed, positionals } = parseArgs({ args, allowPositionals: true, options: flags[command] });
  const values: Record<string, unknown> = parsed;
  const [runId] = positionals;
  const max = maxCandidates(values['max-candidates']);
  const only = typeof values.only === 'string' ? values.only : undefined;
  parsePackageFilter(only);
  const durationMs = values.duration === undefined ? undefined : parseShiftDuration(values.duration);
  if (durationMs === undefined && (values.interval !== undefined || values['log-file'] !== undefined)) throw new Error('Overnight flags require a duration');
  const intervalMs = values.interval === undefined ? 900_000 : parseShiftDuration(values.interval);
  const logFile = typeof values['log-file'] === 'string' ? resolve(cwd, rawPath(values['log-file'])) : undefined;
  if ((command === 'resume' && positionals.length !== 1) || positionals.length > (command === 'report' || command === 'resume' ? 1 : 0)) throw new Error('Invalid arguments');
  if (runId !== undefined && runIdKind(runId) === 'legacy') {
    if (Object.keys(values).length) throw new ShiftCommandError('Legacy journals do not support shift options.');
    return undefined;
  }
  const dryRun = values['dry-run'] === true;
  const publicReleaseResearch = values['public-release-research'] === true;
  if (publicReleaseResearch && (values['local-only'] !== true || dryRun)) {
    throw new ShiftCommandError('--public-release-research requires --local-only and cannot be used with --dry-run.');
  }
  const selected = await configRoot(cwd, typeof values.config === 'string' ? values.config : undefined, dryRun);
  const runsRoot = join(selected.cwd, 'runs');
  const stateKind = runId === undefined ? undefined : await modernStateKind(runsRoot, runId);
  for (const file of ['.env', 'repos.json', 'repos.example.json']) await stateFile(join(selected.cwd, file));
  const config = await loadConfig({ cwd: selected.cwd, dryRun });
  if (selected.file && selected.file !== config.repoSource) throw new Error('Conflicting config file');
  const secrets = [config.githubToken, config.sonarToken, config.nightshiftLlmApiKey];
  const checked = (text: string) => { assertStateContainsNoCredentials(text, secrets); return text; };
  if (command === 'discover') {
    const result = dryRun ? { queue: [], reposScanned: 0, failures: 0 } : await discoverShiftQueue(config.repos, selected.cwd, discover);
    return checked(values.json ? JSON.stringify(result) : `${result.queue.length} candidate(s) across ${result.reposScanned}/${config.repos.length} repositories`);
  }
  if (command === 'run' && dryRun && config.repoSource === 'repos.example.json' && args.length === 1) return undefined;
  const output = typeof values['output-dir'] === 'string' ? resolve(cwd, rawPath(values['output-dir'])) : undefined;
  const outside = [...await Promise.all(config.repos.map(repo => realpath(resolve(selected.cwd, repo.localPath)))), resolve(selected.cwd, '.worktrees/targets')];
  const report = async (id?: string) => {
    const artifacts = await generateShiftReport({ runsRoot, outside, ...(id ? { runId: id } : {}), ...(output ? { outputDir: output } : {}) });
    return [artifacts.markdown.path, artifacts.html.path, artifacts.json.path].join('\n');
  };
  if (command === 'report') return checked(await report(runId));
  const requirePublishingSettings = () => {
    const missing = missingPublishingSettings(config);
    if (missing.length) throw new ShiftCommandError(`Missing publishing settings: ${missing.join(', ')}.`);
  };
  if (command === 'run' && !dryRun) requireSafeTls();
  if (!pipelineOptions && command === 'run' && !dryRun && values['local-only'] !== true) requirePublishingSettings();
  let runtime: Awaited<ReturnType<typeof createOmegaRuntime>> | undefined;
  const pipeline: NonNullable<ShiftOptions['pipelineOptions']> = pipelineOptions ?? (async state => {
    requireSafeTls();
    if (state.mode === 'publish') requirePublishingSettings();
    runtime ??= await createOmegaRuntime(config);
    return { runtime, worktreeRoot: resolve(selected.cwd, '.worktrees/targets'), credentialValues: secrets.filter((value): value is string => Boolean(value)),
      ...(config.githubToken ? { githubToken: config.githubToken } : {}), ...(config.sonarToken ? { sonarToken: config.sonarToken } : {}),
      ...(config.sonarOrg ? { sonarOrganization: config.sonarOrg } : {}) };
  });
  const options: ShiftOptions = { cwd: selected.cwd, runsRoot, repos: config.repos, discover, dryRun,
    localOnly: values['local-only'] === true, ignoreMemory: values['ignore-memory'] === true, wipCap: config.wipCap, maxRetries: config.maxRetries,
    ...(max === undefined ? {} : { maxCandidates: max }), ...(only === undefined ? {} : { only }),
    pipelineOptions: publicReleaseResearch ? async (state, item) => ({ ...await pipeline(state, item),
      publicReleaseResearch: state.mode === 'local-only' }) : pipeline };
  if (durationMs !== undefined) {
    const result = await withShutdownSignal(signal => runOvernightShift({ ...options, durationMs, intervalMs, signal, secrets,
      ...(logFile ? { logFile } : {}), ...(output ? { outputDir: output } : {}) }));
    return overnightSummary(result, secrets);
  }
  if (runId && stateKind === 'overnight') {
    const overnightFile = join(runsRoot, runId, 'overnight.json');
    return resumeOvernight(runId, overnightFile, options, outside, secrets, output ?? join(runsRoot, runId), report);
  }
  const result = runId ? await resumeLogged(runId, options, outside, secrets) : { ...await runShiftPass(options), logWarning: [] };
  const recovery = recoveryCandidate(result.state);
  const summary = [`Run: ${result.runId}`, `Status: ${recovery ? 'RECOVERY_REQUIRED' : result.state.status}`, `Queue: ${result.state.queue.length}`, ...result.logWarning,
    ...result.state.crashRecoveries.map(entry => `Recovered from: ${entry.resumedFromStep}`)];
  if (recovery) {
    if (recovery.worktreeFailure) summary.push(`${recovery.worktreeFailure}: ${worktreeFailureMessages[recovery.worktreeFailure]}`);
    const configArgs = values.config === undefined ? '' : ' --config <same-config>';
    summary.push(`Once the recovery condition is resolved, run: npm run start -- resume ${result.runId}${configArgs}`);
    summary.push(await report(result.runId).catch(() => `Morning Report could not be written. Retry with: npm run start -- report ${result.runId}${configArgs} --output-dir <writable-directory>`));
    throw new ShiftCommandError(checked(summary.join('\n')));
  }
  if (output && result.state.status === 'COMPLETED') summary.push(await report(result.runId));
  return checked(summary.join('\n'));
}
