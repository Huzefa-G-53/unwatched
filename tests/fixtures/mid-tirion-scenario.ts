import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { engineerGit } from '../../src/agents/engineer-audit.js';
import { processLiveness, recordedPid } from '../../src/engine/process-identity.js';
import { sanitizeChildEnv } from '../../src/engine/process-runner.js';
import { BRANCH_PREFIX, upgradeKey } from '../../src/engine/upgrade-identity.js';
import { assertInterruptedWriterGone } from '../../src/workflows/regression-rollback.js';
import { readRemoteHead } from '../../src/workflows/pr-lifecycle-git.js';

import { stageCitation } from './reviewer-evidence.js';

const key = upgradeKey('fixture', 'widget', '2.0.0');
const branch = `${BRANCH_PREFIX}${key.slice(4)}`;
const probe = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readWidget } from '../../app.mjs';\ntest('locked behavior', () => assert.equal(readWidget(), 'stable'));\n";

async function setup(root: string, target: string, localOnly: boolean, interruptVerification: boolean) {
  await mkdir(target);
  await engineerGit(target, 'init', '-b', 'main');
  if (!localOnly) {
    await engineerGit(target, 'init', '--bare', join(root, 'remote.git'));
    await engineerGit(target, 'remote', 'add', 'origin', join(root, 'remote.git'));
  }
  await engineerGit(target, 'config', 'user.name', 'NightShift Fixture');
  await engineerGit(target, 'config', 'user.email', 'fixture@example.invalid');
  const files = {
    'package.json': JSON.stringify({ name: 'widget', exports: './widget.mjs', scripts: { test: 'node --test suite.mjs' }, dependencies: { widget: '1.0.0', 'widget-failed': '1.0.0' } }),
    'app.mjs': 'import { widget } from "widget";\nexport const readWidget = () => widget.legacy?.() ?? "changed";\nexport const value = readWidget();\n',
    'widget.mjs': `import { readFile } from 'node:fs/promises';\nconst { dependencies } = JSON.parse(await readFile(new URL('./package.json', import.meta.url)));\nexport const widget = dependencies.widget === '1.0.0' ? { legacy: () => 'stable' } : { stable: () => 'stable' };\n`,
    'suite.mjs': "import { test } from 'node:test';\nimport { equal } from 'node:assert/strict';\nimport { value } from './app.mjs';\ntest('existing stable behavior', () => equal(value, 'stable'));\n",
    '.gitignore': 'node_modules/\n',
  };
  await Promise.all(Object.entries(files).map(([name, content]) => writeFile(join(target, name), content)));
  if (interruptVerification) {
    await writeFile(join(target, 'suite.mjs'), `import { equal } from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { value } from './app.mjs';
const root = ${JSON.stringify(root)};
if ((await readFile('app.mjs', 'utf8')).includes('widget.stable ??')) {
  const binding = JSON.parse(await readFile(join(root, 'verify-binding'), 'utf8'));
  let first = true;
  try { await writeFile(join(root, 'barrier'), JSON.stringify({ ...binding, childPid: process.ppid }), { flag: 'wx', flush: true }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; first = false; }
  if (first) await new Promise(() => setInterval(() => {}, 1000));
  await writeFile(join(root, 'verification-resumed'), 'suite reran', { flag: 'wx' });
}
equal(value, 'stable');
`);
  }
  if (localOnly) {
    const dependencies = { widget: '1.0.0', 'widget-failed': '1.0.0' };
    await writeFile(join(target, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      '': { dependencies }, 'node_modules/widget': { version: '1.0.0' }, 'node_modules/widget-failed': { version: '1.0.0' },
    } }));
  }
  await engineerGit(target, 'add', '--all');
  await engineerGit(target, 'commit', '-m', 'Fixture baseline');
  await writeFile(join(root, 'repos.json'), JSON.stringify([{ id: 'fixture', name: 'Fixture', localPath: target,
    repoUrl: 'https://github.com/fixture/app', baseBranch: 'main', testCommand: `"${process.execPath}" --test suite.mjs`,
    sonarProjectKey: 'fixture-app', maxOpenPrs: 3 }]));
}

function model(name: string, attempt: number, evidence: string) {
  if (attempt === 1) {
    return { idempotencyKey: upgradeKey('fixture', name, '2.0.0'), affectedFiles: name === 'widget' ? ['app.mjs'] : [],
      breakingChanges: name === 'widget' ? ['The legacy method moved to stable'] : [], sonarRiskNotes: [evidence], shouldDefer: false, deferReason: null };
  }
  if (name !== 'widget') return { rootCauseCategory: 'REPAIR_EXHAUSTED', recommendation: 'DEFER_UPGRADE', conciseReason: evidence };
  if (attempt === 2) return { fileExtension: '.test.mjs', testCaseNames: ['locked behavior'], code: probe };
  assert.equal(attempt, 3, 'Expected exactly one review after analysis and the probe');
  return { decision: 'APPROVE', verdict: { classification: 'NOISE_FALSE_POSITIVE', confidence: 0.95, evidence: [stageCitation('REPAIRED_UPGRADE', 'locked'), evidence], repairGuidance: null, deferReason: null }, findings: [] };
}

function fixtureServer(target: string, evidence: string) {
  let created = 0;
  let promoted = 0;
  let body = '';
  let refuse = false;
  const calls = new Map<string, number>();
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const reply = (value: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
      if (url.pathname === '/model') {
        const name = url.searchParams.get('candidate') ?? '';
        const count = (calls.get(name) ?? 0) + 1;
        calls.set(name, count);
        reply(model(name, count, evidence));
        return;
      }
      if (!url.pathname.startsWith('/github/')) { res.writeHead(404).end(); return; }
      if (url.searchParams.get('state') === 'all' && refuse) { res.writeHead(503).end(evidence); return; }
      const head = await readRemoteHead(target, branch);
      if (url.pathname === '/github/graphql') {
        assert.equal(created, 1);
        promoted++;
        reply({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, headRefOid: head } } } });
        return;
      }
      if (req.method === 'POST' || req.method === 'PATCH') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { body: string };
        body = payload.body;
        if (req.method === 'POST') created++;
      }
      const repo = { full_name: 'fixture/app' };
      const pr = { number: 7, node_id: 'PR_7', html_url: 'https://github.com/fixture/app/pull/7', state: 'open', draft: !promoted, body,
        head: { ref: branch, sha: head, repo }, base: { ref: 'main', repo } };
      reply(url.pathname.endsWith('/7') || req.method === 'POST' ? pr : created ? [pr] : []);
    })().catch(() => res.writeHead(500).end());
  });
  return { server, calls, counts: () => ({ created, promoted }), refuseAbsence: (enabled: boolean) => { refuse = enabled; } };
}

interface Worker { child: ChildProcess; done: Promise<number | null>; diagnostics: () => string }

async function hardKill(worker: Worker, childPid?: number) {
  const pid = worker.child.pid;
  if (!pid || worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  if (process.platform === 'win32') {
    assert(worker.child.kill('SIGKILL'), 'Could not hard-kill the owning process');
  } else {
    // runCommand starts the fixture writer in a separate group; this harness owns both groups.
    if (childPid) process.kill(-childPid, 'SIGKILL');
    process.kill(-pid, 'SIGKILL');
  }
  assert.notEqual(await worker.done, 0);
}

interface Barrier { runId: string; childPid: number; cwd: string; admin: string }

async function readBarrier(root: string, worker: Worker): Promise<Barrier> {
  const deadline = performance.now() + 120_000;
  while (performance.now() < deadline) {
    const text = await readFile(join(root, 'barrier'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (text?.endsWith('}')) return JSON.parse(text) as Barrier;
    if (worker.child.exitCode !== null || worker.child.signalCode !== null) break;
    await delay(100);
  }
  const log = await readFile(join(root, 'runs', 'night-shift.log'), 'utf8').catch(() => 'No shift log');
  throw new Error(`Fixture writer did not reach the barrier:\n${log}\n${worker.diagnostics()}`);
}

async function assertSentinelsAbsent(directory: string, values: readonly string[]) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await assertSentinelsAbsent(path, values);
    else if (entry.isFile()) {
      const bytes = await readFile(path);
      assert(!values.some(value => bytes.includes(value)), `Credential was written to ${entry.name}`);
    }
  }
}

export async function runMidTirionScenario({ checkRemoteFailure = false, interruptInstall = false, localOnly = false, interruptVerification = false }:
  { checkRemoteFailure?: boolean; interruptInstall?: boolean; localOnly?: boolean; interruptVerification?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-mid-tirion-'));
  const target = join(root, 'target');
  const secrets = { NIGHTSHIFT_LLM_API_KEY: randomUUID(), GITHUB_TOKEN: randomUUID(), SONAR_TOKEN: randomUUID() };
  const values = Object.values(secrets);
  const workerSecrets = localOnly ? { NIGHTSHIFT_LLM_API_KEY: secrets.NIGHTSHIFT_LLM_API_KEY } : secrets;
  const fixture = fixtureServer(target, Object.values(workerSecrets).join(' '));
  const workers: Worker[] = [];
  let barrier: Barrier | undefined;
  try {
    await setup(root, target, localOnly, interruptVerification);
    fixture.server.listen(0, '127.0.0.1');
    await once(fixture.server, 'listening');
    const address = fixture.server.address();
    assert(address && typeof address !== 'string');
    const endpointForEnvironment = `http://127.0.0.1:${address.port}`;
    const launch = (...args: string[]): Worker => {
      const script = fileURLToPath(new URL('./shift-crash-worker.ts', import.meta.url));
      const mode = interruptVerification ? 'mid-verification' : localOnly ? 'mid-local-tirion' : interruptInstall ? 'mid-install' : 'mid-tirion';
      const child = spawn(process.execPath, ['--import', 'tsx', script, root, `http://127.0.0.1:${address.port}`, mode, ...args], {
        env: { ...sanitizeChildEnv(process.env), ...workerSecrets,
          NIGHTSHIFT_LLM_BASE_URL: endpointForEnvironment, NIGHTSHIFT_LLM_MODEL: 'fixture-nightshift-model',
          OPENAI_BASE_URL: endpointForEnvironment, OPENAI_MODEL: 'fixture-inherited-model', OPENAI_API_KEY: 'fixture-inherited-key' },
        shell: false, windowsHide: true, detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const done = new Promise<number | null>((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
      void done.catch(() => undefined);
      let stderr = '';
      child.stdout.resume();
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      const worker = { child, done, diagnostics: () => values.reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), stderr) };
      workers.push(worker);
      return worker;
    };
    const first = launch('run', localOnly ? '--local-only' : '--duration=6h');
    barrier = await readBarrier(root, first);
    assert(recordedPid(barrier.childPid));
    const checkpoints = join(root, '.omega', 'checkpoints');
    const reservation = (await readdir(checkpoints)).find(name => name.endsWith(interruptInstall ? '-stage-b-0.started' : '-regression-1.started'));
    assert(reservation, 'Tirion reservation was not persisted');
    const marker = JSON.parse(await readFile(join(checkpoints, reservation), 'utf8')) as Record<string, unknown>;
    assert.equal(marker.childPid, barrier.childPid);
    if (interruptVerification) assert.equal(marker.verificationStarted, true);
    assert.equal(marker.ownerPid, first.child.pid);
    assert.equal(typeof marker.childRecordedUptimeSec, 'number');
    assert.ok(marker.childProcessStartTime === null || typeof marker.childProcessStartTime === 'string');
    assert.equal(await processLiveness(barrier.childPid), 'alive');
    await hardKill(first, barrier.childPid);
    const confirmationDeadline = performance.now() + 5_000;
    while (true) {
      try { await assertInterruptedWriterGone(marker); break; }
      catch (error) {
        if (performance.now() >= confirmationDeadline) throw error;
        await delay(75);
      }
    }
    const pass = join(root, 'runs', barrier.runId);
    const output = join(pass, 'report');
    if (interruptVerification) {
      const second = launch('resume', barrier.runId, '--output-dir', output);
      assert.equal(await second.done, 1, second.diagnostics());
      const proof = JSON.parse(await readFile(join(root, 'verified-recovery.json'), 'utf8')) as {
        status: string; stage: string; attempts: number; recovered: number[]; antiCheat: boolean; probeDigest: string;
      };
      assert.deepEqual(proof, { status: 'REPAIRED', stage: 'CLEAN_UPGRADE', attempts: 1, recovered: [1], antiCheat: true,
        probeDigest: proof.probeDigest });
      assert.match(proof.probeDigest, /^[a-f0-9]{64}$/);
      assert.deepEqual(fixture.counts(), { created: 0, promoted: 0 });
      assert.equal(fixture.calls.get('widget'), 2, 'Neither analysis nor locked probe may replay');
      assert.equal(await readFile(join(root, 'repair-complete'), 'utf8'), 'verified edit not replayed');
      assert.equal(await readFile(join(root, 'verification-resumed'), 'utf8'), 'suite reran');
      await assertSentinelsAbsent(join(root, '.omega'), values);
      await assertSentinelsAbsent(join(root, 'runs'), values);
      return { log: '', markdown: '', runId: barrier.runId, verification: proof };
    }
    async function resume(expectedExit: 0 | 1 = 0) {
      const second = launch('resume', barrier!.runId, '--output-dir', output);
      let timer: NodeJS.Timeout | undefined;
      try {
        const code = await Promise.race([second.done, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Fixture resume exceeded its deadline')), 150_000);
        })]);
        assert.equal(code, expectedExit, second.diagnostics());
      } finally { clearTimeout(timer); }
      return JSON.parse(await readFile(join(pass, 'shift.json'), 'utf8')) as {
        status: string; mode: string;
        queue: { status: string; outcome: string; report?: { evidence?: { probeDigest?: string; recoveredAttempts?: number[] } } }[];
      };
    }
    if (checkRemoteFailure) {
      fixture.refuseAbsence(true);
      const blocked = await resume(1);
      assert.equal(blocked.status, 'RUNNING', 'The pass remains resumable while recovery is required');
      assert.equal(blocked.queue[0]?.status, 'IN_PROGRESS');
      assert.equal(blocked.queue[0]?.outcome, 'RECOVERY_REQUIRED');
      assert.match(await readFile(join(barrier.cwd, 'app.mjs'), 'utf8'), /partial tracked edit/);
      assert.equal((await lstat(join(barrier.admin, 'index.lock'))).isFile(), true);
      assert.equal(fixture.counts().created, 0);
      fixture.refuseAbsence(false);
    }
    const state = await resume();
    assert.equal(state.status, 'COMPLETED', `Resume outcome: ${state.queue[0]?.outcome}`);
    assert.equal(state.mode, localOnly ? 'local-only' : 'publish');
    assert.equal(state.queue[0]?.outcome, localOnly ? 'REPAIRED' : 'PROMOTED_READY');
    if (localOnly) assert.deepEqual(state.queue[0]?.report?.evidence?.recoveredAttempts, [1]);
    if (!localOnly) assert.equal(state.queue[1]?.outcome, 'INSTALL_FAIL');
    assert.match(state.queue[0]?.report?.evidence?.probeDigest ?? '', /^[a-f0-9]{64}$/);
    assert.deepEqual(fixture.counts(), { created: localOnly ? 0 : 1, promoted: localOnly ? 0 : 1 });
    assert.equal(fixture.calls.get('widget'), 3, 'Analysis and locked probe must not replay');
    assert.equal(await readFile(join(root, 'repair-complete'), 'utf8'), localOnly ? 'in-place rollback verified' : 'recreated checkout verified');
    const log = await readFile(join(root, 'runs', 'night-shift.log'), 'utf8');
    assert.equal(log.includes('[WORKTREE_RECREATED]'), !localOnly);
    assert(log.includes('[TIRION_ATTEMPT]'));
    if (localOnly) assert.equal((await engineerGit(target, 'remote')).trim(), '');
    const markdown = await readFile(join(output, 'morning-report.md'), 'utf8');
    if (!localOnly) assert.match(markdown, /regression caught in Stage B and repaired in Stage C/);
    for (const extension of ['html', 'json']) assert((await lstat(join(output, `morning-report.${extension}`))).isFile());
    await assertSentinelsAbsent(join(root, '.omega'), values);
    await assertSentinelsAbsent(join(root, 'runs'), values);
    return { log, markdown, runId: barrier.runId };
  } finally {
    try {
      for (const [index, worker] of workers.entries()) {
        await hardKill(worker, index === 0 ? barrier?.childPid : undefined);
        await worker.done.catch(() => undefined);
      }
    } finally {
      fixture.server.closeAllConnections();
      await new Promise<void>(resolve => { fixture.server.close(() => resolve()); });
    }
    // All paths used by the scenario are under this freshly allocated fixture root.
    assert(relative(tmpdir(), root).startsWith('nightshift-mid-tirion-'));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}
