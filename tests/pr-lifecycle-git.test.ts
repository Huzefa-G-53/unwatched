import { afterEach, describe, expect, it, vi } from 'vitest';
import * as runner from '../src/engine/process-runner.js';
import { defaultLifecycleGit } from '../src/workflows/pr-lifecycle-git.js';

const target = { owner: 'fixture', repo: 'widget-app' };
const branch = 'nightshift/upgrade';
const head = '1'.repeat(40);
const ref = `refs/heads/${branch}`;
const cwd = process.cwd();

// Stand in for Git with a real child that reports only these non-secret inputs.
const childScript = `
  const { GIT_TERMINAL_PROMPT, GCM_INTERACTIVE, SSH_ASKPASS, GITHUB_TOKEN } = process.env;
  console.log(JSON.stringify({ GIT_TERMINAL_PROMPT, GCM_INTERACTIVE, SSH_ASKPASS, GITHUB_TOKEN,
    gitKeys: Object.keys(process.env).filter(key => /^GIT_/i.test(key)) }));
`;

function interceptGit(fail = false) {
  const runChild = runner.runCommand;
  const network = vi.fn();
  vi.spyOn(runner, 'runCommand').mockImplementation(async (command, args, options) => {
    expect(command).toBe('git');
    if (args.includes('get-url')) {
      return { exitCode: 0, timedOut: false, stdout: 'https://github.com/fixture/widget-app\n', stderr: '', durationMs: 0 };
    }
    const child = await runChild(process.execPath, ['-e', childScript], options);
    expect(child.exitCode).toBe(0);
    network(args, JSON.parse(child.stdout), options.timeoutMs);
    return { ...child, exitCode: fail ? 128 : 0, stderr: fail ? 'Authentication failed' : '',
      stdout: args.includes('ls-remote') ? `${head}\t${ref}\n` : '' };
  });
  return network;
}

describe('publication Git authentication', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('enforces noninteractive auth in the actual child for both push and remote head reads', async () => {
    for (const [name, value] of Object.entries({ GIT_TERMINAL_PROMPT: '1', GCM_INTERACTIVE: 'Always',
      GIT_ASKPASS: 'untrusted', SSH_ASKPASS: 'untrusted', git_config_count: '1', GIT_CONFIG_KEY_0: 'http.sslVerify',
      GIT_CONFIG_VALUE_0: 'false', GITHUB_TOKEN: 'fixture-not-for-the-child' })) vi.stubEnv(name, value);
    const network = interceptGit();
    await defaultLifecycleGit.push(cwd, branch, head, target);
    await expect(defaultLifecycleGit.remoteHead(cwd, branch, target)).resolves.toBe(head);
    const prefix = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'http.followRedirects=false',
      '-c', 'credential.interactive=false', '-c', 'core.askPass='];
    const child = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', gitKeys: ['GIT_TERMINAL_PROMPT'] };
    expect(network.mock.calls).toEqual([
      [[...prefix, '-c', 'core.hooksPath=/dev/null', 'push', 'origin', `${head}:${ref}`], child, 60_000],
      [[...prefix, 'ls-remote', '--refs', 'origin', ref], child, 15_000],
    ]);
  });

  it('fails authentication without replaying the push or retrying the remote read', async () => {
    const network = interceptGit(true);
    await expect(defaultLifecycleGit.push(cwd, branch, head, target)).rejects.toThrow('Remote Git push failed');
    expect(network).toHaveBeenCalledTimes(1);
    await expect(defaultLifecycleGit.remoteHead(cwd, branch, target)).rejects.toThrow('Remote Git head read failed');
    expect(network).toHaveBeenCalledTimes(2);
  });
});
