import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkoutFingerprint, effectiveLockfile, engineerGit } from '../agents/engineer-audit.js';
import type { EngineeringInput } from '../agents/migration-engineer.js';
import type { Installer } from '../engine/raw-upgrade.js';
import { passed, runStageCommand } from '../engine/stage-command.js';
import { extractExecutedTestCount } from '../engine/anti-cheat.js';
import { readUpgradeEvidence, runStageC } from '../engine/stage-runner.js';

export class CleanVerificationFailure extends Error {}

export async function verifyCleanCommit(input: EngineeringInput, head: string, tree: string,
  restoreProbe: (cwd: string) => Promise<void>, installer?: Installer) {
  const root = await mkdtemp(join(tmpdir(), 'nightshift-reproduction-'));
  const cwd = join(root, 'checkout');
  let safeToRemove = true;
  let boundary = 'MATERIALIZE';
  try {
    const common = (await engineerGit(input.worktreePath, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trimEnd();
    await mkdir(cwd);
    await engineerGit(cwd, 'init');
    await engineerGit(cwd, '-c', 'protocol.file.allow=always', 'fetch', '--no-tags', '--no-recurse-submodules', '--', common, head);
    await engineerGit(cwd, '-c', `core.hooksPath=${join(root, 'no-hooks')}`, 'checkout', '--detach', head);
    if ((await engineerGit(cwd, 'rev-parse', 'HEAD^{tree}')).trim() !== tree || !await effectiveLockfile(cwd)) {
      throw new Error('Clean verification tree or lockfile unavailable');
    }
    boundary = 'PROBE';
    await restoreProbe(cwd);
    const pinned = await checkoutFingerprint(cwd, input.probeManifest);
    const unchanged = async () => await checkoutFingerprint(cwd, input.probeManifest) === pinned;
    safeToRemove = false;
    boundary = 'INSTALL';
    const install = await (installer ? installer(cwd) : runStageCommand(cwd, ['npm', 'ci', '--ignore-scripts'], 300_000, true));
    safeToRemove = true;
    if (!passed(install) || !await unchanged()) throw new Error('Clean installation did not verify');
    safeToRemove = false;
    boundary = 'VERIFY';
    const result = await runStageC(cwd, input.repo, input.baseline, input.baseline.probeCommandArgs, unchanged, true);
    safeToRemove = true;
    const evidence = readUpgradeEvidence(result);
    const count = extractExecutedTestCount(evidence?.suiteStdout ?? '') ?? extractExecutedTestCount(evidence?.suiteStderr ?? '');
    const originalCount = input.baseline.existingTestCount;
    if (originalCount != null && (count === null || count < originalCount)) throw new Error('Clean suite count was not reproduced');
    if (result.classification !== 'CLEAN_UPGRADE' || !result.existingTestsPassed || (input.probeManifest && !result.probeTestsPassed) || !await unchanged()) {
      throw new Error('Clean verification did not reproduce the proposed repair');
    }
    return { tree, head, probeSha256: input.probeManifest?.probeSha256 ?? null, classification: result.classification };
  } catch {
    throw new CleanVerificationFailure(boundary);
  } finally {
    if (safeToRemove) await rm(root, { recursive: true, force: true });
  }
}
