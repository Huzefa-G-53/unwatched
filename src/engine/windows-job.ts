import { execFile, spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { captureProcessIdentity } from './process-identity.js';
import type { ProcessOptions, ProcessResult } from './process-runner.js';
import { ProcessTerminationUnconfirmed } from './process-tree.js';

export interface WindowsJobEvidence {
  receipt: string;
  nonce: string;
  ownerStart: string;
  childStart: string;
}

const supervisor = fileURLToPath(new URL('./windows-job-supervisor.cs', import.meta.url));
const compile = promisify(execFile);

async function compileSupervisor(root: string, destination: string, env: NodeJS.ProcessEnv) {
  const framework = process.arch === 'ia32' ? 'Framework' : 'Framework64';
  const compiler = join(root, 'Microsoft.NET', framework, 'v4.0.30319', 'csc.exe');
  await compile(compiler, ['/nologo', '/target:exe', `/out:${destination}`, supervisor], {
    cwd: dirname(supervisor), env, windowsHide: true, timeout: 10_000, maxBuffer: 8192,
  });
}

function quote(value: string) {
  if (value.includes('\0')) throw new Error('Invalid Windows process argument');
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&')}"`;
}

async function executable(file: string, env: NodeJS.ProcessEnv): Promise<string> {
  if (isAbsolute(file)) return file;
  if (basename(file) !== file || !/^[\w.-]+$/.test(file)) throw new Error('Invalid Windows executable');
  const path = Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ?? '';
  const name = /\.exe$/i.test(file) ? file : `${file}.exe`;
  for (const directory of path.split(delimiter).map(value => value.replace(/^"|"$/g, '')).filter(isAbsolute)) {
    const candidate = join(directory, name);
    try { await access(candidate); return candidate; } catch { /* Continue searching trusted executable paths. */ }
  }
  throw new Error('Cannot locate Windows executable for a contained operation');
}

class Capture {
  private size = 0;
  private chunks: Buffer[] = [];
  constructor(private readonly limit: number) {}
  add(chunk: Buffer) {
    this.size += chunk.length;
    if (this.size <= this.limit) this.chunks.push(chunk);
    else this.chunks = [];
  }
  text() { return Buffer.concat(this.chunks).toString('utf8'); }
}

async function readReceipt(path: string) {
  const entry = await lstat(path);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 256 || resolve(path).toLowerCase() !== (await realpath(path)).toLowerCase()) {
    throw new Error('Invalid Windows Job Object receipt');
  }
  return (await readFile(path, 'ascii')).split(' ');
}

export async function windowsJobStopped(evidence: unknown, ownerPid: number, childPid: number, ownerStart: unknown): Promise<boolean> {
  if (process.platform !== 'win32' || !evidence || typeof evidence !== 'object') return false;
  const { receipt, nonce, ownerStart: started, childStart } = evidence as Partial<WindowsJobEvidence>;
  if (typeof receipt !== 'string' || !isAbsolute(receipt) || basename(receipt) !== 'stopped' ||
    typeof nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(nonce) || started !== ownerStart || typeof started !== 'string' ||
    typeof childStart !== 'string' || !/^\d{1,24}$/.test(childStart)) return false;
  try {
    const fields = await readReceipt(receipt);
    return fields.slice(0, 5).join(' ') === [nonce, ownerPid, started, childPid, childStart].join(' ') &&
      fields.length === 7 && ['owner', 'exit', 'timeout', 'cancelled'].includes(fields[5] ?? '') && /^\d+$/.test(fields[6] ?? '');
  } catch { return false; }
}

export async function runWindowsJob(file: string, args: readonly string[], options: ProcessOptions, env: NodeJS.ProcessEnv): Promise<ProcessResult> {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) throw new Error('Windows SystemRoot is unavailable');
  const owner = await captureProcessIdentity();
  if (!owner.processStartTime) throw new Error('Cannot identify Windows job owner');
  const ownerStart = owner.processStartTime;
  const target = await executable(file, env);
  const controlDir = await realpath(await mkdtemp(join(tmpdir(), 'nightshift-job-')));
  const receipt = join(controlDir, 'stopped');
  const nonce = randomUUID();
  const started = performance.now();
  const timeout = options.timeoutMs ?? 60_000;
  let persisted = false;
  let release: Promise<void> | undefined;
  let cancellation: Promise<void> | undefined;
  const helper = join(controlDir, 'supervisor.exe');
  try {
    await compileSupervisor(root, helper, env);
    const configuration = [process.pid, ownerStart, timeout, [target, ...args].map(quote).join(' '), options.cwd,
      Buffer.from(options.stdin ?? '').toString('base64'), receipt, nonce].map(value => Buffer.from(String(value)).toString('base64')).join('\n');
    // Detach from libuv's parent-owned subprocess job, not from our explicit owner handle.
    const child = spawn(helper, [], { cwd: dirname(supervisor), env, windowsHide: true, shell: false, detached: true, stdio: 'pipe' });
    const output = new Capture(options.maxOutputBytes ?? Infinity);
    const errors = new Capture(options.maxOutputBytes ?? Infinity);
    let hello: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let identity: { pid: number; start: string } | undefined;
    let releaseError: unknown;
    child.stdin.on('error', () => { /* The process exit/receipt determines termination. */ });
    child.stderr.on('data', (data: Buffer) => errors.add(data));
    child.stdout.on('data', (data: Buffer) => {
      if (identity) { output.add(data); return; }
      hello = Buffer.concat([hello, data]);
      const nl = hello.indexOf(10);
      if (nl < 0 && hello.length <= 128) return;
      const match = /^READY ([1-9]\d{0,9}) (\d{1,24})\r?$/.exec(hello.subarray(0, nl).toString('ascii'));
      if (!match?.[1] || !match[2]) { child.stdin.end(); return; }
      identity = { pid: Number(match[1]), start: match[2] };
      output.add(hello.subarray(nl + 1));
      const { pid, start } = identity;
      release = Promise.resolve().then(async () => {
        if (options.onSpawn) {
          persisted = true;
          await options.onSpawn(pid, { receipt, nonce, ownerStart, childStart: start });
        }
        child.stdin.end(options.signal?.aborted ? 'cancel\n' : `${nonce}\n`);
      }).catch((error: unknown) => { releaseError = error; child.stdin.end(); });
    });
    const signal = options.signal;
    // Leave the release pipe closed. The supervisor observes cancellation through its private control directory.
    const cancel = () => {
      cancellation = writeFile(`${receipt}.cancel`, nonce, { flag: 'wx' }).catch(() => undefined);
    };
    const listener = signal ? addAbortListener(signal, cancel) : undefined;
    const status = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => {
        // Never signal the child PID. Closing the supervisor's sole job handle kills the tree.
        child.kill();
        reject(new ProcessTerminationUnconfirmed());
      }, Math.min(timeout + 15_000, 2_147_483_647));
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); resolve(code); });
      child.stdin.write(`${configuration}\n`);
    }).finally(() => listener?.[Symbol.dispose]());
    if (!identity) throw new Error(`Windows job did not initialize: ${errors.text().slice(0, 500)}`);
    let fields: string[];
    try { fields = await readReceipt(receipt); } catch { throw new ProcessTerminationUnconfirmed(); }
    if (status !== 0 || fields.length !== 7 || fields.slice(0, 5).join(' ') !== [nonce, process.pid, ownerStart, identity.pid, identity.start].join(' ')) {
      throw new ProcessTerminationUnconfirmed();
    }
    if (releaseError) throw new ProcessTerminationUnconfirmed();
    const timedOut = fields[5] === 'timeout' || (fields[5] === 'cancelled' && options.signal?.aborted === true);
    if (!timedOut && fields[5] !== 'exit') throw new ProcessTerminationUnconfirmed();
    return { exitCode: timedOut ? null : Number(fields[6]), timedOut, stdout: timedOut && options.maxOutputBytes !== undefined ? '' : output.text(),
      stderr: timedOut && options.maxOutputBytes !== undefined ? '' : errors.text(), durationMs: performance.now() - started };
  } finally {
    // Do not let a delayed journal write race the next operation, even after a deadline.
    await release;
    await cancellation;
    if (cancellation) await rm(`${receipt}.cancel`, { force: true }).catch(() => undefined);
    if (persisted) await rm(helper, { force: true }).catch(() => undefined);
    if (!persisted) await rm(controlDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
