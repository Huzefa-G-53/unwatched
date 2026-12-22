import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runCommand } from '../src/engine/process-runner.js';
import { processLiveness } from '../src/engine/process-identity.js';
import type { WindowsJobEvidence } from '../src/engine/windows-job.js';
import { assertInterruptedWriterGone } from '../src/workflows/regression-rollback.js';

async function until<T>(attempt: () => Promise<T>, diagnostics = () => ''): Promise<T> {
  const deadline = performance.now() + 25_000;
  let last: unknown;
  while (performance.now() < deadline) {
    try { return await attempt(); } catch (error) { last = error; }
    await delay(75);
  }
  throw new Error(`Windows job test deadline: ${diagnostics()}`, { cause: last });
}

describe.skipIf(process.platform !== 'win32')('Windows Job Object containment', () => {
  let root: string;
  let receipt: WindowsJobEvidence | undefined;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'nightshift-job-test-')); });
  afterEach(async () => {
    if (receipt) await rm(dirname(receipt.receipt), { recursive: true, force: true });
    receipt = undefined;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  it('delivers stdin and literal arguments, preserves exit codes, and bounds output', async () => {
    const result = await runCommand(process.execPath, ['-e', 'process.stdin.on("data", b => {const fs = require("node:fs"); fs.writeSync(1, process.argv[1]+":"+b+"\\n"); fs.writeSync(2, b); fs.writeSync(2, "x".repeat(40))}); process.exitCode=7;', 'a "literal" \\'], {
      cwd: root, stdin: 'stdin', maxOutputBytes: 25, onSpawn: async (_pid, proof) => { receipt = proof; },
    });
    expect(result).toMatchObject({ exitCode: 7, timedOut: false, stdout: 'a "literal" \\:stdin\n', stderr: '' });
    expect(receipt).toBeDefined();
  }, 35_000);

  it('stops timed-out jobs and never releases a writer when the reservation fails', async () => {
    const stopped = await runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: root, timeoutMs: 4000, onSpawn: async (_pid, proof) => { receipt = proof; },
    });
    expect(stopped).toMatchObject({ timedOut: true, exitCode: null });
    if (receipt) await rm(dirname(receipt.receipt), { recursive: true, force: true });
    await expect(runCommand(process.execPath, ['-e', 'require("node:fs").writeFileSync("forbidden", "mutation")'], {
      cwd: root, onSpawn: async (_pid, proof) => { receipt = proof; throw new Error('simulated durable reservation failure'); },
    })).rejects.toThrow('termination could not be confirmed');
    await expect(stat(join(root, 'forbidden'))).rejects.toMatchObject({ code: 'ENOENT' });
  }, 35_000);

  it('fails closed when CreateProcessW cannot initialize the writer', async () => {
    let released = false;
    await expect(runCommand(join(root, 'missing.exe'), [], { cwd: root,
      onSpawn: async () => { released = true; },
    })).rejects.toThrow('CreateProcessW(suspended job member) failed (Win32 2)');
    expect(released).toBe(false);
  }, 35_000);

  it('hard-kills only the owner and uses native zero-active receipt on restart', async () => {
    expect((await runCommand('git', ['init'], { cwd: root })).exitCode).toBe(0);
    const markerPath = join(root, 'owner.json');
    const script = fileURLToPath(new URL('./fixtures/windows-job-owner.ts', import.meta.url));
    const owner = spawn(process.execPath, ['--import', 'tsx', script, root, markerPath], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    const ownerClosed = once(owner, 'close');
    const unrelatedClosed = once(unrelated, 'close');
    let errors = '';
    owner.stderr.on('data', (data: Buffer) => { errors += data.toString('utf8'); });
    try {
      const marker = await until(async () => JSON.parse(await readFile(markerPath, 'utf8')) as {
        ownerPid: number; childPid: number; windowsJob: WindowsJobEvidence;
      }, () => errors);
      receipt = marker.windowsJob;
      const descendant = await until(async () => Number(await readFile(join(root, 'descendant.pid'), 'utf8')), () => errors);
      const log = join(root, 'descendant.log');
      await until(async () => stat(log), () => errors);
      expect(owner.kill('SIGKILL')).toBe(true);
      await ownerClosed;
      await until(() => assertInterruptedWriterGone(marker)).catch(async (error: unknown) => {
        const present = await stat(marker.windowsJob.receipt).then(() => true, () => false);
        throw new Error(`Owner-kill receipt present: ${present}; writer: ${await processLiveness(marker.childPid)}; descendant: ${await processLiveness(descendant)}`, { cause: error });
      });
      expect(await processLiveness(marker.childPid)).toBe('missing');
      expect(await processLiveness(descendant)).toBe('missing');
      expect(await processLiveness(unrelated.pid)).toBe('alive');
      const bytes = (await stat(log)).size;
      await delay(200);
      expect((await stat(log)).size).toBe(bytes);
      await expect(assertInterruptedWriterGone({ ...marker, windowsJob: { ...marker.windowsJob, childStart: '0' } })).rejects.toThrow();
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL');
      unrelated.kill('SIGKILL');
      await Promise.all([ownerClosed, unrelatedClosed]);
    }
  }, 55_000);
});
