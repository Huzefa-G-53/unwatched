import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/cli.js';
import { discoverDependencies, parseDiscoveryOutputs } from '../src/engine/discovery.js';
import { runCommand, sanitizeChildEnv } from '../src/engine/process-runner.js';
import { ProcessTerminationUnconfirmed } from '../src/engine/process-tree.js';
import { upgradeKey } from '../src/engine/upgrade-identity.js';

const repo = { id: 'demo', name: 'Demo', repoUrl: 'https://github.com/example/demo', localPath: '.', baseBranch: 'main', testCommand: 'npm test', sonarProjectKey: 'demo', maxOpenPrs: 3 };
const report = (value: unknown, exitCode = 0) => ({ stdout: JSON.stringify(value), stderr: '', exitCode, timedOut: false, durationMs: 0 });
const emptyAudit = report({ vulnerabilities: {} });
const outdated = report({
  zebra: { current: '1.0.0', latest: '2.0.0' },
  alpha: { current: '1.0.0', latest: '2.0.0' },
  minor: { current: '1.0.0', latest: '1.1.0' },
  '@types/node': { current: '22.0.0', latest: '22.0.1' },
}, 1);

describe('discovery', () => {
  it('reads nonzero npm reports, ranks advisories first, and breaks ties by name', () => {
    const audit = report({ vulnerabilities: { '@types/node': { via: [{ source: 1 }, { source: 1 }, 'nested'] } } }, 1);
    const candidates = parseDiscoveryOutputs(repo, outdated, audit);
    expect(candidates.map(({ packageName }) => packageName)).toEqual(['@types/node', 'alpha', 'zebra', 'minor']);
    expect(candidates.map(({ semverDiff }) => semverDiff)).toEqual(['patch', 'major', 'major', 'minor']);
    expect(candidates[0]).toMatchObject({ advisoryCount: 2, idempotencyKey: expect.stringMatching(/^dep-demo-types-node-[a-f0-9]+-22\.0\.1$/) });
    expect(upgradeKey('demo', '@types/node', '22.0.1')).not.toBe(upgradeKey('demo', 'types-node', '22.0.1'));
  });

  it('skips missing, invalid, linked, equal, and decreasing versions', () => {
    const packages = report({
      missing: { latest: '1.0.0' }, invalid: { current: '01.0.0', latest: '2.0.0' },
      local: { current: '1.0.0', latest: '2.0.0', wanted: 'file:../local' },
      linked: { current: '1.0.0', latest: '2.0.0', link: true },
      equal: { current: '1.0.0+aaa', latest: '1.0.0+bbb' },
      older: { current: '1.0.0-beta.10', latest: '1.0.0-beta.2' },
      stable: { current: '1.0.0-rc.2', latest: '1.0.0' },
    });
    expect(parseDiscoveryOutputs(repo, packages, emptyAudit).map(({ packageName }) => packageName)).toEqual(['stable']);
    expect(parseDiscoveryOutputs(repo, report({}), emptyAudit)).toEqual([]);
  });

  it('rejects malformed or failed npm reports without echoing their contents', () => {
    expect(() => parseDiscoveryOutputs(repo, { ...outdated, stdout: 'not json' }, emptyAudit)).toThrow('npm outdated returned invalid JSON');
    expect(() => parseDiscoveryOutputs(repo, outdated, report({ error: { code: 'EAUDIT' } }, 1))).toThrow('npm audit returned an invalid report');
    expect(() => parseDiscoveryOutputs(repo, outdated, { ...emptyAudit, stderr: 'npm ERR! connection failed' })).toThrow('reported a tool error');
    expect(() => parseDiscoveryOutputs(repo, outdated, { ...emptyAudit, timedOut: true })).toThrow('did not finish');
    expect(() => parseDiscoveryOutputs(repo, outdated, report({ vulnerabilities: [] }))).toThrow('missing its vulnerabilities object');
  });

  it.each(['notice\r\n\tNPM ERROR failed', '\n npm\n\tERR!\n', '\u2028  ERROR: failure'])('rejects npm diagnostics in %j', (stderr) => {
    expect(() => parseDiscoveryOutputs(repo, { ...outdated, stderr }, emptyAudit)).toThrow('reported a tool error');
  });

  it('keeps warnings and errors without a diagnostic prefix from invalidating JSON', () => {
    const stderr = 'npm WARN old metadata\r\nnotice: npm error text\r\n   \t\r\nerror:no separator';
    expect(parseDiscoveryOutputs(repo, { ...outdated, stderr }, emptyAudit)).toHaveLength(4);
  });

  it('keeps upgrade keys stable when slug limits cut at separators', () => {
    const id = `${'a'.repeat(31)}-tail`;
    const name = `@scope/${'n'.repeat(41)}.tail`;
    const key = upgradeKey(id, name, '2.0.0');
    expect(key).toMatch(new RegExp(`^dep-${'a'.repeat(31)}-scope-${'n'.repeat(41)}-[a-f0-9]{20}-2\\.0\\.0$`));
  });

  it('uses separate npm argument arrays and passes only sanitized environment values', async () => {
    const run = vi.fn().mockResolvedValueOnce({ ...emptyAudit, stdout: 'true\n' }).mockResolvedValueOnce(outdated).mockResolvedValueOnce(emptyAudit);
    vi.stubEnv('NIGHTSHIFT_LLM_API_KEY', 'synthetic');
    try {
      await expect(discoverDependencies(repo, run)).resolves.toHaveLength(4);
      expect(run.mock.calls.map(([file, args]) => [file, args])).toEqual([
        ['npm', ['config', 'get', 'strict-ssl', '--offline', '--logs-max=0', '--no-update-notifier']],
        ['npm', ['outdated', '--json', '--strict-ssl=true']], ['npm', ['audit', '--json', '--strict-ssl=true']],
      ]);
      expect(run.mock.calls[0]?.[2]).toMatchObject({ cwd: '.' });
      expect(run.mock.calls[0]?.[2]?.env).not.toHaveProperty('NIGHTSHIFT_LLM_API_KEY');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('persists live discoveries and records the run while dry-run still avoids the scanner', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'discovery-cli-'));
    try {
      await writeFile(join(cwd, 'repos.json'), JSON.stringify([repo]));
      const candidates = parseDiscoveryOutputs(repo, outdated, emptyAudit);
      const discover = vi.fn().mockResolvedValue(candidates);
      expect(await runCli(['discover', '--dry-run'], cwd, discover)).toContain('Discovery stub');
      expect(discover).not.toHaveBeenCalled();
      const result = await runCli(['discover'], cwd, discover);
      expect(discover).toHaveBeenCalledWith(expect.objectContaining({ localPath: cwd }));
      expect(result).toContain('Repository\tPackage');
      const runId = result.split('Run: ')[1];
      if (!runId) throw new Error('Missing discovery run ID');
      const path = join(cwd, 'runs', runId);
      expect(JSON.parse(await readFile(join(path, 'discovered.json'), 'utf8'))).toEqual(candidates);
      expect(await readFile(join(path, 'events.jsonl'), 'utf8')).toContain('"type":"discovery_completed"');
      await expect(runCli(['discover'], cwd, vi.fn().mockRejectedValue(new Error('npm audit did not finish')))).rejects.toThrow('demo: npm audit did not finish');
      expect(await readdir(join(cwd, 'runs'))).toHaveLength(3);
    } finally {
      await rm(cwd, { recursive: true });
    }
  });
});

describe('process runner', () => {
  it('strips configured secrets case-insensitively without mutating the caller', () => {
    const source = { GITHUB_TOKEN: 'x', SONAR_TOKEN: 'x', OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'x', GEMINI_API_KEY: 'x',
      NIGHTSHIFT_LLM_API_KEY: 'x', NIGHTSHIFT_LLM_MODEL: 'x', nightshift_llm_base_url: 'x', OPENAI_BASE_URL: 'x',
      OpenAI_Model: 'x', custom_secret: 'x', custom_token: 'x', custom_api_key: 'x', PATH: 'unchanged' };
    expect(sanitizeChildEnv(source)).toEqual({ PATH: 'unchanged' });
    expect(source.GITHUB_TOKEN).toBe('x');
  });

  it('passes Windows and POSIX shell metacharacters literally and captures nonzero output', async () => {
    const literal = '" & | %PATH% $(example)';
    const script = 'console.log(process.argv[1]); console.error(process.env.TEST_SECRET ?? "missing"); process.exitCode = 7;';
    const output = await runCommand(process.execPath, ['-e', script, literal], { cwd: process.cwd(), env: { ...process.env, TEST_SECRET: 'synthetic' } });
    expect(output).toMatchObject({ stdout: `${literal}\n`, stderr: 'missing\n', exitCode: 7, timedOut: false });
    expect(output.durationMs).toBeGreaterThan(0);
  });

  it('stops a real grandchild heartbeat before returning a confirmed timeout', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'nightshift-tree-'));
    const heartbeat = join(cwd, 'heartbeat');
    const grandchild = `
      const { appendFileSync } = require('node:fs');
      const beat = () => appendFileSync(process.argv[1], '.');
      beat();
      setInterval(beat, 25);
    `;
    const child = `
      const worker = require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]]);
      process.on('SIGTERM', () => worker.kill());
      worker.on('exit', () => process.exit());
      setInterval(() => {}, 1000);
    `;
    try {
      const result = await runCommand(process.execPath, ['-e', child, grandchild, heartbeat], { cwd, timeoutMs: 2000 });
      expect(result).toMatchObject({ timedOut: true, exitCode: null });
      const stopped = await readFile(heartbeat, 'utf8');
      expect(stopped.length).toBeGreaterThan(1);
      await delay(150);
      expect(await readFile(heartbeat, 'utf8')).toBe(stopped);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }, 15_000);

  it.skipIf(process.platform !== 'win32')('rejects unconfirmed tree termination even after stopping the direct child', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'nightshift-kill-failure-'));
    const pidFile = join(cwd, 'pid');
    const env = { ...process.env };
    vi.stubEnv('SystemRoot', join(cwd, 'missing-system-root'));
    try {
      const script = `
        require('node:fs').writeFileSync(process.argv[1], String(process.pid));
        setInterval(() => {}, 1000);
      `;
      await expect(runCommand(process.execPath, ['-e', script, pidFile], { cwd, env, timeoutMs: 2000 }))
        .rejects.toBeInstanceOf(ProcessTerminationUnconfirmed);
      const pid = Number(await readFile(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } finally {
      vi.unstubAllEnvs();
      await rm(cwd, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(process.platform !== 'win32')('does not confirm tree termination when the utility exits nonzero', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'nightshift-kill-nonzero-'));
    const system = join(cwd, 'System32');
    const pidFile = join(cwd, 'pid');
    const env = { ...process.env };
    const worker = `
      require('node:fs').writeFileSync(process.argv[1], String(process.pid));
      setTimeout(() => {}, 60_000);
    `;
    const parent = `
      require('node:child_process').spawn(process.execPath, ['-e', process.argv[1], process.argv[2]], { cwd: require('node:os').tmpdir(), detached: true, stdio: 'ignore' }).unref();
      setTimeout(() => process.exit(0), 3000);
    `;
    try {
      await mkdir(system);
      // Node launches successfully but rejects /PID as a script and exits nonzero.
      await copyFile(process.execPath, join(system, 'taskkill.exe'));
      vi.stubEnv('SystemRoot', cwd);
      await expect(runCommand(process.execPath, ['-e', parent, worker, pidFile], { cwd, env, timeoutMs: 2000 }))
        .rejects.toBeInstanceOf(ProcessTerminationUnconfirmed);
      const pid = Number(await readFile(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect(process.kill(pid, 0)).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      const recorded = await readFile(pidFile, 'utf8').catch(() => '');
      const pid = Number(recorded);
      if (Number.isSafeInteger(pid) && pid > 1) {
        try { process.kill(pid, 'SIGKILL'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      await rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 20_000);

  it.skipIf(process.platform === 'win32')('forces termination when the process group ignores SIGTERM', async () => {
    const script = `
      process.on('SIGTERM', () => {});
      console.log(process.pid);
      setInterval(() => {}, 1000);
    `;
    const result = await runCommand(process.execPath, ['-e', script], { cwd: process.cwd(), timeoutMs: 2000 });
    expect(result).toMatchObject({ timedOut: true, exitCode: null });
    expect(result.stdout.trim()).toMatch(/^\d+$/);
    const pid = Number(result.stdout.trim());
    expect(() => process.kill(-pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  }, 10_000);

  it('times out a child and resolves npm without a shell', async () => {
    const cwd = process.cwd();
    await expect(runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { cwd, timeoutMs: 100 })).resolves.toMatchObject({ timedOut: true, exitCode: null });
    await expect(runCommand('npm', ['--version'], { cwd })).resolves.toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/^\d+\./) });
  });
});
