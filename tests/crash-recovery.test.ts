import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { engineerGit } from '../src/agents/engineer-audit.js';
import { upgradeKey, BRANCH_PREFIX } from '../src/engine/upgrade-identity.js';
import { acquirePinnedWorktree, removePinnedWorktree } from '../src/engine/worktree-manager.js';
import { readRemoteHead } from '../src/workflows/pr-lifecycle-git.js';
import { withWorkflowLease } from '../src/workflows/pr-lifecycle-journal.js';
import { linuxStartTime, processLiveness } from '../src/engine/process-identity.js';
import { runMidTirionScenario } from './fixtures/mid-tirion-scenario.js';

import { stageCitation } from './fixtures/reviewer-evidence.js';

it('distinguishes a reboot, PID reuse, and a live matching or unavailable identity', async () => {
  let probes = 0;
  const identity = { recordedUptimeSec: 100, processStartTime: '123' };
  const dependencies = { uptime: () => 120, exists: () => { probes++; return true; }, lookup: async () => '123' };
  expect(await processLiveness(42, identity, { ...dependencies, uptime: () => 10 })).toBe('rebooted');
  expect(probes).toBe(0);
  expect(await processLiveness(42, identity, { ...dependencies, lookup: async () => '456' })).toBe('reused');
  expect(await processLiveness(42, identity, dependencies)).toBe('alive');
  expect(await processLiveness(42, identity, { ...dependencies, lookup: async () => undefined })).toBe('alive');
  expect(await processLiveness(42, {}, { ...dependencies, exists: () => false })).toBe('missing');
  expect(linuxStartTime(`42 (name) with a parenthesis) S ${Array.from({ length: 18 }, () => '0').join(' ')} 123 0`)).toBe('123');
});

it('uses the OS liveness probe when only the process start lookup is overridden', async () => {
  expect(await processLiveness(process.pid, { processStartTime: '123' }, { lookup: async () => '456' })).toBe('reused');
});

it('recreates a mid-Tirion checkout only after remote absence is confirmed and persists no sentinel credentials', async () => {
  const result = await runMidTirionScenario({ checkRemoteFailure: true });
  expect(result.log).toContain('[WORKTREE_RECREATED]');
  expect(result.markdown).toContain('Ready for review');
}, 360_000);

it.skipIf(process.platform !== 'win32')('recreates an interrupted Stage B installation using the native receipt', async () => {
  const result = await runMidTirionScenario({ interruptInstall: true });
  expect(result.log).toContain('[WORKTREE_RECREATED]');
  expect(result.markdown).toContain('Ready for review');
}, 360_000);

it('resumes a native interrupted local-only repair in place without replaying the analyst or probe', async () => {
  const result = await runMidTirionScenario({ localOnly: true });
  expect(result.markdown).toContain('Local results — not published');
  expect(result.markdown).toContain('Confirmed guarded recovery of repair attempt\\(s\\): 1');
  expect(result.markdown).not.toContain('https://github.com/fixture/app/pull/');
}, 150_000);

it('resumes native Stage C verification without replaying a successful local-only edit', async () => {
  const result = await runMidTirionScenario({ localOnly: true, interruptVerification: true });
  expect(result.verification).toMatchObject({ status: 'REPAIRED', stage: 'CLEAN_UPGRADE', attempts: 1, recovered: [1], antiCheat: true });
}, 150_000);

it('reclaims a real process lease after hard-kill without executing child cleanup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-dead-owner-'));
  const lease = join(root, 'shift.lease');
  const marker = join(root, 'durable-marker');
  const script = `
import { writeFile } from 'node:fs/promises';
import { withWorkflowLease } from './src/workflows/pr-lifecycle-journal.ts';
await withWorkflowLease(process.argv[1], async () => {
  await writeFile(process.argv[2], 'checkpoint-ready', { flush: true, flag: 'wx' });
  process.stdout.write('READY\\n');
  await new Promise(resolve => setInterval(() => {}, 1000));
});`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script, lease, marker], {
    shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.stderr.resume();
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Child did not reach the lease barrier')), 20_000);
      const finish = (error?: Error) => { clearTimeout(timer); if (error) reject(error); else resolve(); };
      let output = '';
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8');
        if (output.includes('READY\n')) finish();
      });
      child.once('error', finish);
      child.once('close', () => finish(new Error('Child exited before the lease barrier')));
    });
    await expect(withWorkflowLease(lease, async () => undefined)).rejects.toThrow('already held');
    expect(child.kill('SIGKILL')).toBe(true);
    const status = await exited;
    expect(status.code === 0 && status.signal === null).toBe(false);
    expect(await readFile(marker, 'utf8')).toBe('checkpoint-ready');
    await expect(withWorkflowLease(lease, async () => 'recovered')).resolves.toBe('recovered');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it('finishes cleanup after deletion of an atomically retired checkout was interrupted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-retired-'));
  try {
    const source = join(root, 'source');
    await mkdir(source);
    await engineerGit(source, 'init', '-b', 'main');
    await engineerGit(source, 'config', 'user.name', 'Fixture');
    await engineerGit(source, 'config', 'user.email', 'fixture@example.invalid');
    await writeFile(join(source, 'tracked.txt'), 'baseline');
    await engineerGit(source, 'add', '--all');
    await engineerGit(source, 'commit', '-m', 'baseline');
    const baseRef = (await engineerGit(source, 'rev-parse', 'HEAD')).trim();
    const owner = 'a'.repeat(64);
    const input = { baseRef, owner, worktreeRoot: join(root, 'worktrees'),
      repo: { id: 'fixture', name: 'Fixture', localPath: source, repoUrl: 'https://github.com/fixture/app', baseBranch: 'main',
        testCommand: 'npm test', sonarProjectKey: 'fixture-app', maxOpenPrs: 3 },
      candidate: { repoId: 'fixture', packageName: 'widget', currentVersion: '1.0.0', targetVersion: '2.0.0', semverDiff: 'major' as const,
        idempotencyKey: upgradeKey('fixture', 'widget', '2.0.0'), advisoryCount: 0, priorityScore: 1 } };
    const checkout = await acquirePinnedWorktree(input);
    const retired = `${checkout.worktreePath}.cleanup-${owner}`;
    await rename(checkout.worktreePath, retired);
    await rm(join(retired, '.git'));
    await expect(removePinnedWorktree(input, 'b'.repeat(40), async () => false)).rejects.toThrow('branch drift');
    expect(await readFile(join(retired, 'tracked.txt'), 'utf8')).toBe('baseline');
    const verify = async () => { throw new Error('A retired checkout cannot be verified again'); };
    await expect(removePinnedWorktree(input, baseRef, verify)).rejects.toThrow('identity could not be verified');
    expect(await readFile(join(retired, 'tracked.txt'), 'utf8')).toBe('baseline');
    const { dev, ino, birthtimeNs } = await lstat(retired, { bigint: true });
    await writeFile(`${retired}.identity`, `${dev}:${ino}:${birthtimeNs}`);
    await removePinnedWorktree(input, baseRef, verify);
    await removePinnedWorktree(input, baseRef, verify);
    expect(await engineerGit(source, 'worktree', 'list', '--porcelain')).not.toContain(checkout.branchName);
    await expect(readFile(join(retired, 'tracked.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 45_000);

it('resumes a hard-killed shift through promotion without replaying analysis', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-real-shift-'));
  const target = join(root, 'target');
  const key = upgradeKey('fixture', 'widget', '2.0.0');
  const branch = `${BRANCH_PREFIX}${key.slice(4)}`;
  const modelCalls = new Map<string, number>();
  const analystCalls = () => modelCalls.get('widget') ?? 0;
  let created = 0;
  let promoted = 0;
  let patched = 0;
  let body = '';
  let promotedHead: string | null = null;
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const path = url.pathname;
      const reply = (value: unknown) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
      if (path === '/model') {
        const name = url.searchParams.get('candidate') ?? '';
        const count = (modelCalls.get(name) ?? 0) + 1;
        modelCalls.set(name, count);
        if (count === 1) {
          const defer = name === 'widget-deferred';
          reply({ idempotencyKey: upgradeKey('fixture', name, '2.0.0'), affectedFiles: [], sonarRiskNotes: [], breakingChanges: [],
            shouldDefer: defer, deferReason: defer ? 'Fixture deferral' : null });
        } else if (name === 'widget-failed') {
          reply({ rootCauseCategory: 'REPAIR_EXHAUSTED', recommendation: 'DEFER_UPGRADE', conciseReason: 'Fixture install failure' });
        } else if (name === 'widget' && count === 2) {
          reply({ decision: 'APPROVE', verdict: { classification: 'NOISE_FALSE_POSITIVE', confidence: 0.95, evidence: [stageCitation('RAW_UPGRADE', 'suite-only')], repairGuidance: null, deferReason: null }, findings: [] });
        } else {
          res.writeHead(400).end();
        }
        return;
      }
      if (!path.startsWith('/github/')) { res.writeHead(404); res.end(); return; }
      const head = await readRemoteHead(target, branch);
      const repo = { full_name: 'fixture/app' };
      if (path === '/github/graphql') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query?: string; variables?: { id?: string } };
        if (req.method !== 'POST' || !request.query?.includes('markPullRequestReadyForReview') || request.variables?.id !== 'PR_7' || created !== 1) {
          res.writeHead(400); res.end(); return;
        }
        promoted++;
        promotedHead = head;
        reply({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false, headRefOid: head } } } });
        return;
      }
      if (req.method === 'POST' || req.method === 'PATCH') {
        const expectedPath = req.method === 'POST' ? '/github/repos/fixture/app/pulls' : '/github/repos/fixture/app/pulls/7';
        if (path !== expectedPath) { res.writeHead(404); res.end(); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { body: string };
        body = request.body;
        if (req.method === 'POST') created++;
        else patched++;
      }
      const pr = { number: 7, node_id: 'PR_7', html_url: 'https://github.com/fixture/app/pull/7', state: 'open', draft: !promoted, body,
        head: { ref: branch, sha: head, repo }, base: { ref: 'main', repo } };
      reply(path.endsWith('/7') || req.method === 'POST' ? pr : created ? [pr] : []);
    })().catch(() => { res.writeHead(500); res.end(); });
  });
  const children: { child: ReturnType<typeof spawn>; done: Promise<number | null> }[] = [];
  try {
    await mkdir(target);
    await engineerGit(target, 'init', '-b', 'main');
    await engineerGit(target, 'init', '--bare', join(root, 'bare.git'));
    await engineerGit(target, 'remote', 'add', 'origin', join(root, 'bare.git'));
    await engineerGit(target, 'config', 'user.name', 'Fixture');
    await engineerGit(target, 'config', 'user.email', 'fixture@example.invalid');
    await writeFile(join(target, 'package.json'), JSON.stringify({ dependencies: { widget: '1.0.0', 'widget-deferred': '1.0.0', 'widget-failed': '1.0.0' } }));
    await writeFile(join(target, 'suite.mjs'), "import { test } from 'node:test';\ntest('baseline', () => {});\n");
    await engineerGit(target, 'add', '--all');
    await engineerGit(target, 'commit', '-m', 'baseline');
    await writeFile(join(root, 'repos.json'), JSON.stringify([{ id: 'fixture', name: 'Fixture', localPath: target,
      repoUrl: 'https://github.com/fixture/app', baseBranch: 'main', testCommand: `\"${process.execPath}\" --test suite.mjs`,
      sonarProjectKey: 'fixture-app', maxOpenPrs: 3 }]));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture address');
    const launch = (...args: string[]) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'tests/fixtures/shift-crash-worker.ts', root, `http://127.0.0.1:${address.port}`, ...args],
        { shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      const done = new Promise<number | null>((resolve, reject) => {
        child.once('close', resolve);
        child.once('error', reject);
      });
      void done.catch(() => undefined);
      children.push({ child, done });
      let stderr = '';
      child.stderr.on('data', (buffer: Buffer) => { stderr += buffer.toString('utf8'); });
      return { child, done, diagnostics: () => stderr };
    };
    const first = launch('run');
    await Promise.race([once(first.child.stdout, 'data', { signal: AbortSignal.timeout(60_000) }), first.done.then(code => { throw new Error(`Early worker exit: ${code} (${analystCalls()} model calls): ${first.diagnostics()}`); })]);
    const runId = await readFile(join(root, 'barrier'), 'utf8');
    expect(analystCalls()).toBe(1);
    expect(first.child.kill('SIGKILL')).toBe(true);
    expect(await first.done).not.toBe(0);
    const output = join(root, 'report');
    const second = launch('resume', runId, '--output-dir', output);
    second.child.stdout.resume();
    const resumeCode = await Promise.race([second.done, new Promise<never>((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`Resume stalled: ${analystCalls()}/${created}/${promoted} ${second.diagnostics()}`)), 100_000);
      void second.done.finally(() => clearTimeout(timer)).catch(() => undefined);
    })]);
    expect(resumeCode, second.diagnostics()).toBe(0);
    expect({ created, promoted, patched }).toEqual({ created: 1, promoted: 1, patched: 1 });
    expect(Object.fromEntries(modelCalls)).toEqual({ widget: 2, 'widget-deferred': 1, 'widget-failed': 2 });
    expect(promotedHead).toBe(await readRemoteHead(target, branch));
    const manifest = await readFile(join(root, 'runs', runId, 'shift.json'), 'utf8');
    expect(JSON.parse(manifest) as unknown).toMatchObject({ status: 'COMPLETED', queue: [
      { outcome: 'PROMOTED_READY', status: 'COMPLETED' }, { outcome: 'DEFERRED', status: 'COMPLETED' }, { outcome: 'INSTALL_FAIL', status: 'FAILED' },
    ] });
    expect(manifest).toContain('ANALYST_COMPLETED');
    for (const ext of ['md', 'html']) {
      const report = await readFile(join(output, `morning-report.${ext}`), 'utf8');
      expect(report.replaceAll('\\_', '_')).toContain('ANALYST_COMPLETED');
      expect(report).not.toContain('fixture-private-');
    }
    expect(manifest).not.toContain('fixture-private-');
    expect(await engineerGit(target, 'worktree', 'list', '--porcelain')).not.toContain(branch);
  } finally {
    try {
      for (const { child, done } of children) {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          if (process.platform === 'win32') {
            const kill = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
            const [code] = await once(kill, 'close');
            if (code !== 0 && child.exitCode === null && child.signalCode === null) {
              child.kill('SIGKILL');
              throw new Error('Unable to verify worker tree termination');
            }
          } else {
            try { process.kill(-child.pid, 'SIGKILL'); }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
          }
        }
        await done.catch(() => undefined);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
    await rm(root, { recursive: true, force: true });
  }
}, 200_000);
