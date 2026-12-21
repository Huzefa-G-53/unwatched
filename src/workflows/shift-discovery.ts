import { realpath } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { isCommit } from '../agents/analyst-safety.js';
import { assertInitialCheckout, engineerGit } from '../agents/engineer-audit.js';
import { parseUpgradeCandidate } from '../contracts/schemas.js';
import type { TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import { compareCandidates, discoverDependencies } from '../engine/discovery.js';
import { upgradeKey } from '../engine/upgrade-identity.js';

export interface PlannedUpgrade {
  repoKey: string;
  candidate: UpgradeCandidate;
  pinnedBaseRef: string;
}

async function verifyBase(repo: TargetRepoConfig, expected?: string): Promise<string> {
  const cwd = repo.localPath;
  const root = (await engineerGit(cwd, 'rev-parse', '--show-toplevel')).trim();
  if (relative(cwd, await realpath(root))) throw new Error('Repository path is not a checkout root');
  const ref = `refs/heads/${repo.baseBranch}`;
  const head = (await engineerGit(cwd, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)).trim();
  if (!isCommit(head) || (expected && expected !== head)) throw new Error('Configured baseline changed');
  await assertInitialCheckout(cwd, head);
  return head;
}

export async function discoverShiftQueue(repos: readonly TargetRepoConfig[], cwd: string,
  discover: typeof discoverDependencies = discoverDependencies,
  onFailure?: (repo: string, error: unknown) => Promise<void>) {
  const upgrades: PlannedUpgrade[] = [];
  let failures = 0;
  for (const target of repos) {
    try {
      const repo = { ...target, localPath: await realpath(resolve(cwd, target.localPath)) };
      const pinnedBaseRef = await verifyBase(repo);
      const candidates = await discover(repo);
      await verifyBase(repo, pinnedBaseRef);
      const planned = candidates.map(value => {
        const candidate = parseUpgradeCandidate(value, 'discovery candidate');
        if (candidate.repoId !== repo.id || candidate.idempotencyKey !== upgradeKey(repo.id, candidate.packageName, candidate.targetVersion)) {
          throw new Error('Candidate does not match repository');
        }
        return { repoKey: repo.id, candidate, pinnedBaseRef };
      });
      upgrades.push(...planned);
    } catch (error) {
      failures++;
      await onFailure?.(target.id, error);
    }
  }
  upgrades.sort((a, b) => compareCandidates(a.candidate, b.candidate));
  const seen = new Set<string>();
  const queue = upgrades.filter(({ candidate }) => {
    if (seen.has(candidate.idempotencyKey)) return false;
    seen.add(candidate.idempotencyKey);
    return true;
  });
  return { queue, reposScanned: repos.length - failures, failures };
}
