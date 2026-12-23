import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { engineerGit, inspectGit, untrackedFiles } from '../agents/engineer-audit.js';
import { stateDirectory } from '../integrations/state-files.js';
import { retryRead, TransientRemoteRead } from '../integrations/remote-read.js';
import { runCommand } from '../engine/process-runner.js';
import { isCommit } from '../agents/analyst-safety.js';
import type { ProbeManifest } from '../contracts/schemas.js';
import type { GitHubRepository } from '../integrations/github-pr.js';

export interface LifecycleGitOps {
  remoteHead(cwd: string, branch: string, target: GitHubRepository): Promise<string | null>;
  push(cwd: string, branch: string, head: string, target: GitHubRepository): Promise<void>;
  commit(cwd: string): Promise<void>;
}
function validateRemote(value: string, target: GitHubRepository) {
  const url = URL.parse(value);
  const expected = `/${target.owner}/${target.repo}`.toLowerCase();
  if (url?.origin !== 'https://github.com' || url.username || url.password || url.search || url.hash
    || ![expected, `${expected}.git`].includes(url.pathname.toLowerCase())) throw new Error('Unapproved GitHub origin');
}
/** Inspect the configured fetch and push URLs without contacting origin. */
export async function assertPublishingOrigin(cwd: string, target: GitHubRepository, readGit = engineerGit): Promise<void> {
  const fetch = (await readGit(cwd, 'remote', 'get-url', '--all', 'origin')).trim();
  const push = (await readGit(cwd, 'remote', 'get-url', '--push', '--all', 'origin')).trim();
  if (fetch.includes('\n') || push.includes('\n')) throw new Error('Ambiguous GitHub origin');
  validateRemote(fetch, target);
  validateRemote(push, target);
}
function runRemoteGit(cwd: string, args: readonly string[], timeoutMs: number) {
  // Shell settings do not survive Git env sanitization; impose the unattended policy on the child.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:GIT_|GCM_INTERACTIVE$|SSH_ASKPASS$|LC_ALL$)/i.test(name)));
  return runCommand('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'http.followRedirects=false',
    '-c', 'credential.interactive=false', '-c', 'core.askPass=', ...args], {
    cwd, env: { ...env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' }, timeoutMs,
  });
}

export async function readRemoteHead(cwd: string, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const output = await retryRead(async () => {
    const observed = await runRemoteGit(cwd, ['ls-remote', '--refs', 'origin', ref], 15_000);
    if (observed.exitCode === 0 && !observed.timedOut) return observed.stdout.trim();
    if (observed.timedOut || /requested URL returned error: (?:502|503|504)\b|\b(?:connection reset by peer|recv failure: connection was reset)\b/i.test(observed.stderr)) {
      throw new TransientRemoteRead('Remote Git head read failed');
    }
    throw new Error('Remote Git head read failed');
  });
  if (!output) return null;
  const [head, name] = output.split('\t');
  if (!head || !isCommit(head) || name !== ref) throw new Error('Unverifiable remote head');
  return head;
}
export const defaultLifecycleGit: LifecycleGitOps = {
  async remoteHead(cwd, branch, target) { await assertPublishingOrigin(cwd, target); return readRemoteHead(cwd, branch); },
  async push(cwd, branch, head, target) {
    await assertPublishingOrigin(cwd, target);
    const result = await runRemoteGit(cwd, ['-c', 'core.hooksPath=/dev/null', 'push', 'origin', `${head}:refs/heads/${branch}`], 60_000);
    if (result.exitCode !== 0 || result.timedOut) throw new Error('Remote Git push failed');
  },
  async commit(cwd) {
    await engineerGit(cwd, '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '-m', 'Apply verified dependency migration');
  },
};

export async function revision(cwd: string, branch: string) {
  const actual = (await engineerGit(cwd, 'symbolic-ref', '--quiet', 'HEAD')).trim();
  if (actual !== `refs/heads/${branch}`) throw new Error('Unexpected upgrade branch');
  const head = (await engineerGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
  const tree = (await engineerGit(cwd, 'rev-parse', `${head}^{tree}`)).trim();
  if (!isCommit(head) || !isCommit(tree)) throw new Error('Invalid Git revision');
  return { head, tree };
}
export async function cleanCheckout(cwd: string, head: string, probe?: ProbeManifest): Promise<boolean> {
  const [changes, staged, untracked] = await Promise.all([
    engineerGit(cwd, 'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--name-only', head, '--'),
    engineerGit(cwd, 'diff', '--cached', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--name-only', head, '--'),
    untrackedFiles(cwd, probe),
  ]);
  return !changes && !staged && !untracked.length;
}
async function assertCommitParent(cwd: string, head: string, parent: string): Promise<void> {
  if ((await engineerGit(cwd, 'rev-list', '--parents', '-n', '1', head)).trim() !== `${head} ${parent}`) {
    throw new Error('Unexpected commit history for the verified tree');
  }
}

export async function commitVerifiedTree(cwd: string, branch: string, baseRef: string, expectedTree: string,
  git: Pick<LifecycleGitOps, 'commit'>, probe?: ProbeManifest, expectedParent?: string) {
  const before = await revision(cwd, branch);
  if (before.tree !== expectedTree) {
    if (expectedParent && before.head !== expectedParent) throw new Error('Unexpected checkout head before commit');
    if (await stageTree(cwd, probe) !== expectedTree) throw new Error('Staged tree does not match tested tree');
    await git.commit(cwd);
  }
  const after = await revision(cwd, branch);
  if (after.tree !== expectedTree || after.head === baseRef || !await cleanCheckout(cwd, after.head, probe)) {
    throw new Error('Committed tree does not match tested tree');
  }
  const parent = expectedParent ?? (after.head !== before.head ? before.head : undefined);
  if (parent) await assertCommitParent(cwd, after.head, parent);
  await engineerGit(cwd, 'merge-base', '--is-ancestor', baseRef, after.head);
  return after;
}

export async function previewTree(cwd: string, trustedDirectory: string, probe?: ProbeManifest): Promise<string> {
  const temporary = await mkdtemp(join(await stateDirectory(trustedDirectory), '.tree-index-'));
  const index = join(temporary, 'index');
  try {
    await inspectGit(cwd, ['read-tree', 'HEAD'], undefined, index);
    return await stageTree(cwd, probe, index);
  } finally { await rm(temporary, { recursive: true }); }
}

export async function stageTree(cwd: string, probe?: ProbeManifest, indexFile?: string): Promise<string> {
  await inspectGit(cwd, ['add', '-A', '--', '.', ...(probe ? [`:(exclude,literal)${probe.probeFilePath}`] : [])], undefined, indexFile);
  const tree = (await inspectGit(cwd, ['write-tree'], undefined, indexFile)).trim();
  if (!isCommit(tree)) throw new Error('Invalid staged tree');
  return tree;
}