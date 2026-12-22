import { join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { runCommand } from '../../src/engine/process-runner.js';
import { engineerGit } from '../../src/agents/engineer-audit.js';
import { upgradeKey, BRANCH_PREFIX } from '../../src/engine/upgrade-identity.js';
import { createGitHubPrClient } from '../../src/integrations/github-pr.js';
import { createOmegaRuntime } from '../../src/integrations/omega-runtime.js';
import { atomicStateWrite } from '../../src/integrations/state-files.js';
import { object } from '../../src/agents/analyst-safety.js';
import { dispatchShiftCli } from '../../src/shift-cli.js';
import { readRemoteHead } from '../../src/workflows/pr-lifecycle-git.js';

async function main() {
  const [root, endpoint, ...argv] = process.argv.slice(2);
  const midInstall = argv[0] === 'mid-install';
  const interruptVerification = argv[0] === 'mid-verification';
  const localOnly = argv[0] === 'mid-local-tirion' || interruptVerification;
  const midTirion = argv[0] === 'mid-tirion' || midInstall || localOnly;
  const args = midTirion ? argv.slice(1) : argv;
  if (!root || !endpoint || new URL(endpoint).hostname !== '127.0.0.1') throw new Error('Invalid fixture');
  const repoId = 'fixture';
  const idempotencyKey = upgradeKey(repoId, 'widget', '2.0.0');
  const branch = `${BRANCH_PREFIX}${idempotencyKey.slice(4)}`;
  const target = join(root, 'target');
  const candidate = { repoId, packageName: 'widget', currentVersion: '1.0.0', targetVersion: '2.0.0',
    semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 3, idempotencyKey };
  const runtime = await createOmegaRuntime({ omegaStateDir: join(root, midTirion ? '.omega' : 'omega'),
    nightshiftLlmApiKey: process.env.NIGHTSHIFT_LLM_API_KEY ?? 'fixture-private-omega',
    nightshiftLlmBaseUrl: endpoint, nightshiftLlmModel: 'fixture' });
  const ok = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
  const transport: typeof fetch = (resource, init) => {
    const url = new URL(String(resource));
    return fetch(new URL(`/github${url.pathname}${url.search}`, endpoint), init);
  };
  const candidates = [candidate, ...['widget-deferred', 'widget-failed'].map((packageName, index) => ({ ...candidate,
    packageName, priorityScore: 2 - index, idempotencyKey: upgradeKey(repoId, packageName, candidate.targetVersion) }))];
  const result = await dispatchShiftCli(args, root, async () => localOnly ? [candidate]
    : midTirion ? candidates.filter(entry => entry.packageName !== 'widget-deferred') : candidates,
    async (state, item) => ({
    runtime, polling: { timeoutMs: 15_000, pollIntervalMs: 1000 }, baselineInstaller: async () => ok,
    installer: async (cwd, onSpawn) => {
      if (item.candidate.packageName === 'widget-failed') return { ...ok, exitCode: 17 };
      if (!midInstall || args[0] !== 'run') {
        const { dependencies } = JSON.parse(await readFile(join(cwd, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
        const packages = Object.fromEntries(Object.entries(dependencies).map(([name, version]) => [`node_modules/${name}`, { version }]));
        await writeFile(join(cwd, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies }, ...packages } }));
        return ok;
      }
      const launcher = fileURLToPath(new URL('./fake-tirion.mjs', import.meta.url));
      const admin = (await engineerGit(cwd, 'rev-parse', '--absolute-git-dir')).trimEnd();
      return runCommand(process.execPath, [launcher, 'pause', root, state.runId, admin], { cwd, ...(onSpawn ? { onSpawn } : {}) });
    },
    ...(!localOnly ? { githubClient: createGitHubPrClient({ token: process.env.GITHUB_TOKEN ?? 'fixture-private-github', fetchImpl: transport }) } : {}),
    ...(midTirion ? { tirionExecutor: async (_command, _args, options) => {
      const launcher = fileURLToPath(new URL('./fake-tirion.mjs', import.meta.url));
      const paused = args[0] === 'run';
      const admin = (await engineerGit(options.cwd, 'rev-parse', '--absolute-git-dir')).trimEnd();
      if (!paused && !localOnly) {
        const previous = JSON.parse(await readFile(join(root, 'barrier'), 'utf8')) as { admin: string };
        if (resolve(admin) === resolve(previous.admin)) {
          // Git may reuse the administrative pathname, but not its stale lock or directory identity.
          const identity = (await readFile(join(root, 'old-admin-id'), 'utf8')).trim();
          const { birthtimeNs, ino } = await (await import('node:fs/promises')).lstat(admin, { bigint: true });
          if (`${birthtimeNs}:${ino}` === identity) throw new Error('Fixture checkout was not recreated');
        }
      }
      const mode = interruptVerification ? 'repair-verify' : `${paused ? 'pause' : 'repair'}${localOnly ? '-local' : ''}`;
      return runCommand(process.execPath, [launcher, mode, root, state.runId, admin], options);
    } } satisfies Pick<import('../../src/workflows/upgrade-pipeline.js').UpgradePipelineInput, 'tirionExecutor'> : {}),
    fetchImpl: async () => Response.json({}),
    ...(!localOnly ? { sonarClient: {
      async getPullRequestAnalysis() {
        const commitSha = await readRemoteHead(target, branch);
        return commitSha ? { pullRequestKey: '7', commitSha, branch, analysisDate: '2026-01-02T00:00:00.000Z', qualityGateStatus: 'OK' } : null;
      },
      async getQualityGateDetails() { return { status: 'OK', conditions: [] }; },
      async getProjectIssues() { return []; },
    },
    gitOps: {
      remoteHead: readRemoteHead,
      async commit(path) { await engineerGit(path, 'commit', '-m', 'Verified fixture'); },
      async push(path, ref, sha) { await engineerGit(path, 'push', 'origin', `${sha}:refs/heads/${ref}`); },
    } } : {}),
    async omegaRunner() {
      const url = new URL('/model', endpoint);
      url.searchParams.set('candidate', item.candidate.packageName);
      const response = await fetch(url);
      if (!response.ok) throw new Error('Offline model fixture failed');
      return { content: await response.text() };
    },
    async afterPhase(phase) {
      if (interruptVerification && args[0] === 'resume' && phase === 'ENGINEER_COMPLETED') {
        const records = await runtime.checkpointer.store.list('succeeded');
        const receipts = records.flatMap(record => record.run.steps.map(step => object(object(step.output)?.content)));
        const engineering = object(object(receipts.find(receipt => receipt?.phase === 'ENGINEER_COMPLETED')?.data)?.engineering);
        const probe = object(object(receipts.find(receipt => receipt?.phase === 'ANALYST_COMPLETED')?.data)?.probe);
        await atomicStateWrite(join(root, 'verified-recovery.json'), JSON.stringify({ status: engineering?.status,
          attempts: engineering?.attempts, recovered: engineering?.recoveredRegressionAttempts,
          stage: object(engineering?.stageCResult)?.classification, antiCheat: object(engineering?.antiCheatReport)?.passed,
          probeDigest: probe?.probeSha256 }));
        // Stop at the persisted engineering boundary. This case does not re-test local review or report generation.
        throw new Error('Fixture stopped after the verified engineering receipt');
      }
      if (midTirion || args[0] !== 'run' || phase !== 'ANALYST_COMPLETED') return;
      await atomicStateWrite(join(root, 'barrier'), state.runId);
      process.stdout.write('READY\n');
      await new Promise(() => { setInterval(() => undefined, 1000); });
    },
  }));
  if (result === undefined) throw new Error('Shift dispatcher did not handle command');
  process.stdout.write(`${result}\n`);
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
