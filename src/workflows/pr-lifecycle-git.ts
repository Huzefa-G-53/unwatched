import { engineerGit, untrackedFiles } from '../agents/engineer-audit.js';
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
async function origin(cwd: string, target: GitHubRepository) {
  const fetch = (await engineerGit(cwd, 'remote', 'get-url', '--all', 'origin')).trim();
  const push = (await engineerGit(cwd, 'remote', 'get-url', '--push', '--all', 'origin')).trim();
  if (fetch.includes('\n') || push.includes('\n')) throw new Error('Ambiguous GitHub origin');
  validateRemote(fetch, target);
  validateRemote(push, target);
}
export async function readRemoteHead(cwd: string, branch: string): Promise<string | null> {
  const ref = `refs/heads/${branch}`;
  const output = (await engineerGit(cwd, '-c', 'http.followRedirects=false', 'ls-remote', '--refs', 'origin', ref)).trim();
  if (!output) return null;
  const [head, name] = output.split('\t');
  if (!head || !isCommit(head) || name !== ref) throw new Error('Unverifiable remote head');
  return head;
}
export const defaultLifecycleGit: LifecycleGitOps = {
  async remoteHead(cwd, branch, target) { await origin(cwd, target); return readRemoteHead(cwd, branch); },
  async push(cwd, branch, head, target) {
    await origin(cwd, target);
    await engineerGit(cwd, '-c', 'http.followRedirects=false', '-c', 'core.hooksPath=/dev/null', 'push', 'origin', `${head}:refs/heads/${branch}`);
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
export async function stageTree(cwd: string, probe?: ProbeManifest): Promise<string> {
  await engineerGit(cwd, 'add', '-A', '--', '.', ...(probe ? [`:(exclude,literal)${probe.probeFilePath}`] : []));
  const tree = (await engineerGit(cwd, 'write-tree')).trim();
  if (!isCommit(tree)) throw new Error('Invalid staged tree');
  return tree;
}