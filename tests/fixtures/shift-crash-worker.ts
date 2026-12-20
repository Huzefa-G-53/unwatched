import { join } from 'node:path';
import { engineerGit } from '../../src/agents/engineer-audit.js';
import { upgradeKey, BRANCH_PREFIX } from '../../src/engine/upgrade-identity.js';
import { createGitHubPrClient } from '../../src/integrations/github-pr.js';
import { createOmegaRuntime } from '../../src/integrations/omega-runtime.js';
import { atomicStateWrite } from '../../src/integrations/state-files.js';
import { dispatchShiftCli } from '../../src/shift-cli.js';
import { readRemoteHead } from '../../src/workflows/pr-lifecycle-git.js';

async function main() {
  const [root, endpoint, ...args] = process.argv.slice(2);
  if (!root || !endpoint || new URL(endpoint).hostname !== '127.0.0.1') throw new Error('Invalid fixture');
  const repoId = 'fixture';
  const idempotencyKey = upgradeKey(repoId, 'widget', '2.0.0');
  const branch = `${BRANCH_PREFIX}${idempotencyKey.slice(4)}`;
  const target = join(root, 'target');
  const candidate = { repoId, packageName: 'widget', currentVersion: '1.0.0', targetVersion: '2.0.0',
    semverDiff: 'major' as const, advisoryCount: 0, priorityScore: 3, idempotencyKey };
  const runtime = await createOmegaRuntime({ omegaStateDir: join(root, 'omega'), omnirouteApiKey: 'fixture-private-omega',
    omnirouteBaseUrl: endpoint, omnirouteModel: 'fixture' });
  const ok = { exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
  const transport: typeof fetch = (resource, init) => {
    const url = new URL(String(resource));
    return fetch(new URL(`/github${url.pathname}${url.search}`, endpoint), init);
  };
  const candidates = [candidate, ...['widget-deferred', 'widget-failed'].map((packageName, index) => ({ ...candidate,
    packageName, priorityScore: 2 - index, idempotencyKey: upgradeKey(repoId, packageName, candidate.targetVersion) }))];
  const result = await dispatchShiftCli(args, root, async () => candidates, async (state, item) => ({
    runtime, polling: { timeoutMs: 15_000, pollIntervalMs: 1000 }, baselineInstaller: async () => ok, installer: async () => item.candidate.packageName === 'widget-failed' ? { ...ok, exitCode: 17 } : ok,
    githubClient: createGitHubPrClient({ token: 'fixture-private-github', fetchImpl: transport }),
    fetchImpl: async () => Response.json({}),
    sonarClient: {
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
    },
    async omegaRunner() {
      const url = new URL('/model', endpoint);
      url.searchParams.set('candidate', item.candidate.packageName);
      const response = await fetch(url);
      if (!response.ok) throw new Error('Offline model fixture failed');
      return { content: await response.text() };
    },
    async afterPhase(phase) {
      if (args[0] !== 'run' || phase !== 'ANALYST_COMPLETED') return;
      await atomicStateWrite(join(root, 'barrier'), state.runId);
      process.stdout.write('READY\n');
      await new Promise(() => { setInterval(() => undefined, 1000); });
    },
  }));
  if (result === undefined) throw new Error('Shift dispatcher did not handle command');
  process.stdout.write(`${result}\n`);
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
