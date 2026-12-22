import { basename } from 'node:path';
import { parseMigrationPlan, parseProbeManifest, parseStageExperimentResult, parseTargetRepoConfig, parseUpgradeCandidate } from '../contracts/schemas.js';
import type { MigrationPlan, ProbeManifest, StageExperimentResult, TargetRepoConfig, UpgradeCandidate } from '../contracts/schemas.js';
import type { AntiCheatReport, AntiCheatViolationCode } from '../engine/anti-cheat.js';
import type { SonarGateStatus, SonarIssue } from '../integrations/sonarqube-client.js';
import { redactOmegaCredential } from '../integrations/omega-runtime.js';
import type { OmegaRuntime } from '../integrations/omega-runtime.js';
import { auditUpgrade, authorizeWorktree, checkoutFingerprint, engineerGit, inspectGit, probeIntact, untrackedFiles } from './engineer-audit.js';
import { credentialRedactor, isCommit } from './analyst-safety.js';

export interface ReviewEvidence {
  repo: TargetRepoConfig;
  candidate: UpgradeCandidate;
  migrationPlan: MigrationPlan;
  stageAResult?: StageExperimentResult;
  stageBResult?: StageExperimentResult;
  stageCResult?: StageExperimentResult;
  probeManifest?: ProbeManifest;
  sonarIssues?: readonly SonarIssue[];
  credentialValues?: readonly string[];
  /** Optional redaction for credentials held by upstream clients. */
  redactEvidence?: (text: string) => string;
}

/** The trusted caller must associate these observations with the tested checkout. */
export interface ReviewerGateInput extends ReviewEvidence {
  worktreePath: string;
  baseRef: string;
  headSha?: string;
  stageBinding?: { kind: 'commit' | 'tree'; sha: string; probeSha256?: string };
  baselineTestCount?: number | null;
  candidateTestCount?: number | null;
  /** Stage 4 resolves the intended Draft PR and attests to its analyzed revision. */
  draftPrNumber?: number;
  sonarGate?: { status: SonarGateStatus | 'PENDING'; headSha: string; projectKey: string; pullRequestNumber: number };
  requireSonarGateOk?: boolean;
}

export type BlockingCode = AntiCheatViolationCode | 'INVALID_HANDOFF' | 'HEAD_MISMATCH' | 'BASELINE_NOT_ANCESTOR'
  | 'STAGE_NOT_PASSING' | 'STAGE_BINDING_MISSING' | 'STAGE_BINDING_STALE' | 'SONAR_GATE_MISSING'
  | 'SONAR_GATE_FAILED' | 'SONAR_GATE_STALE' | 'SONAR_TARGET_MISMATCH' | 'CHECKOUT_DIRTY' | 'CHECKOUT_DRIFT' | 'GATE_UNVERIFIABLE'
  | 'EVIDENCE_UNAVAILABLE' | 'REPLY_INVALID' | 'MODEL_FAILED' | 'MODEL_TIMEOUT' | 'MODEL_CANCELLED' | 'CHECKPOINT_FAILED';

export interface ReviewerGateReport {
  passed: boolean;
  verifiedHeadSha: string | null;
  blockingCodes: BlockingCode[];
  antiCheatReport: AntiCheatReport | null;
  probeVerified: boolean;
}

export function reviewRedactor(input: ReviewEvidence, runtime?: OmegaRuntime) {
  const extra = Object.entries(process.env)
    .filter(([key]) => /_(?:SECRET|TOKEN|API_KEY)$/i.test(key)).map(([, value]) => value);
  const redact = credentialRedactor([...extra, ...input.credentialValues ?? []]);
  return (text: string) => {
    const upstream = input.redactEvidence?.(text) ?? text;
    return redact(runtime ? redactOmegaCredential(runtime, upstream) : upstream);
  };
}

export function validateReviewEvidence(input: ReviewEvidence, redact = reviewRedactor(input)) {
  const repo = parseTargetRepoConfig(input.repo, 'repo');
  const candidate = parseUpgradeCandidate(input.candidate, 'candidate');
  const plan = parseMigrationPlan(input.migrationPlan);
  if (repo.id !== candidate.repoId || plan.idempotencyKey !== candidate.idempotencyKey
    || plan.shouldDefer || redact(candidate.idempotencyKey) !== candidate.idempotencyKey) throw new Error('Invalid review handoff');
  const stages = [input.stageAResult, input.stageBResult, input.stageCResult].map((stage, index) => {
    if (stage === undefined) return undefined;
    const parsed = parseStageExperimentResult(stage);
    if (parsed.stage !== ['ORIGINAL', 'RAW_UPGRADE', 'REPAIRED_UPGRADE'][index]) throw new Error('Invalid stage position');
    return parsed;
  });
  return { repo, candidate, plan, stages };
}

function validCount(value: number | null | undefined) {
  return value == null || (Number.isSafeInteger(value) && value >= 0);
}

function validatedGate(input: ReviewerGateInput, redact: (text: string) => string) {
  const evidence = validateReviewEvidence(input, redact);
  const probe = input.probeManifest === undefined ? undefined : parseProbeManifest(input.probeManifest, 'probeManifest');
  if ((probe && probe.idempotencyKey !== evidence.candidate.idempotencyKey) || !isCommit(input.baseRef)
    || (input.headSha !== undefined && !isCommit(input.headSha)) || !validCount(input.baselineTestCount)
    || !validCount(input.candidateTestCount) || (input.requireSonarGateOk !== undefined && typeof input.requireSonarGateOk !== 'boolean')) {
    throw new Error('Invalid review handoff');
  }
  return { ...evidence, probe };
}

function passing(stage: StageExperimentResult | undefined, classification: string, locked: boolean) {
  return stage?.classification === classification && stage.existingTestsPassed && (!locked || stage.probeTestsPassed);
}

function stageAndSonarCodes(input: ReviewerGateInput, stages: ReturnType<typeof validatedGate>['stages'], head: string, tree: string) {
  const codes: BlockingCode[] = [];
  const [a, b, c] = stages;
  if (!passing(a, 'BASELINE_PASS', !!input.probeManifest) || !passing(c ?? b, 'CLEAN_UPGRADE', !!input.probeManifest)) codes.push('STAGE_NOT_PASSING');
  const binding = input.stageBinding;
  if (!binding) codes.push('STAGE_BINDING_MISSING');
  else if (binding.sha !== (binding.kind === 'commit' ? head : binding.kind === 'tree' ? tree : undefined)
    || !isCommit(binding.sha) || binding.probeSha256 !== input.probeManifest?.probeSha256) codes.push('STAGE_BINDING_STALE');
  const sonar = input.sonarGate;
  if (input.requireSonarGateOk !== false) {
    if (!sonar || sonar.status === 'NONE' || sonar.status === 'PENDING') codes.push('SONAR_GATE_MISSING');
    else if (sonar.status !== 'OK') codes.push('SONAR_GATE_FAILED');
    if (sonar && sonar.headSha !== head) codes.push('SONAR_GATE_STALE');
    if (sonar && (!Number.isSafeInteger(input.draftPrNumber) || (input.draftPrNumber ?? 0) < 1
      || sonar.projectKey !== input.repo.sonarProjectKey || sonar.pullRequestNumber !== input.draftPrNumber)) codes.push('SONAR_TARGET_MISMATCH');
  }
  return codes;
}

export interface ReviewSnapshot { cwd: string; head: string; fingerprint: string; probe?: ProbeManifest | undefined }

export async function reviewSnapshotMatches(snapshot: ReviewSnapshot): Promise<boolean> {
  try { return await checkoutFingerprint(snapshot.cwd, snapshot.probe) === snapshot.fingerprint; }
  catch { return false; }
}

export async function verifyReviewerHardGates(input: ReviewerGateInput, redact = reviewRedactor(input),
  capture?: (snapshot: ReviewSnapshot) => void): Promise<ReviewerGateReport> {
  const report: ReviewerGateReport = { passed: false, verifiedHeadSha: null, blockingCodes: [], antiCheatReport: null, probeVerified: false };
  const block = (...codes: BlockingCode[]) => { report.blockingCodes = [...new Set([...report.blockingCodes, ...codes])]; };
  let validated: ReturnType<typeof validatedGate>;
  try { validated = validatedGate(input, redact); }
  catch { block('INVALID_HANDOFF'); return report; }
  try {
    const { repo, candidate, stages, probe } = validated;
    const { cwd, pinned } = await authorizeWorktree(input.worktreePath, repo, input.baseRef);
    const head = (await engineerGit(cwd, 'rev-parse', '--verify', 'HEAD^{commit}')).trim();
    if (!isCommit(head)) throw new Error('Invalid checkout');
    report.verifiedHeadSha = head;
    if (input.headSha !== undefined && input.headSha !== head) block('HEAD_MISMATCH');
    const ancestor = (await engineerGit(cwd, 'merge-base', pinned, head)).trim();
    if (head === pinned || ancestor !== pinned) block('BASELINE_NOT_ANCESTOR');
    const tree = (await engineerGit(cwd, 'rev-parse', `${head}^{tree}`)).trim();
    block(...stageAndSonarCodes(input, stages, head, tree));
    report.probeVerified = await probeIntact(cwd, probe);
    const fingerprint = report.probeVerified ? await checkoutFingerprint(cwd, probe).catch(() => undefined) : undefined;
    const audit = await auditUpgrade({ cwd, pinned, head, candidate, probe, baselineCount: input.baselineTestCount ?? null },
      !stages[2], input.candidateTestCount ?? null);
    report.antiCheatReport = { passed: audit.passed, checkedFiles: [], violations: audit.violations.map(({ code }) => ({ code, filePath: '', snippet: '', message: code })) };
    block(...audit.violations.map(({ code }) => code));
    if (!report.probeVerified) block('PROBE_HASH_MISMATCH');
    const dirty = await engineerGit(cwd, 'diff', '--name-only', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', head, '--');
    if (dirty || (await untrackedFiles(cwd, probe)).length) block('CHECKOUT_DIRTY');
    if (!fingerprint) { if (!report.blockingCodes.length) block('GATE_UNVERIFIABLE'); return report; }
    const snapshot = { cwd, head, fingerprint, probe };
    if (!await reviewSnapshotMatches(snapshot)) block('CHECKOUT_DRIFT');
    report.passed = report.blockingCodes.length === 0;
    if (report.passed) capture?.(snapshot);
  } catch { report.passed = false; block('GATE_UNVERIFIABLE'); }
  return report;
}

const omitted = '[omitted: evidence limit]';
export function boundedText(text: string, redact: (text: string) => string, limit: number): string {
  const safe = redact(text).split('\n').map((line) => {
    if (!line.includes('=') && !line.includes(':')) return line;
    const keys = line.split(/[^A-Za-z0-9_]+/);
    return keys.some((key) => /(?:^|_)(?:SECRET|TOKEN|API_KEY)$/i.test(key)) ? '[omitted: possible credential assignment]' : line;
  }).join('\n');
  return safe.length > limit ? `${safe.slice(0, limit - omitted.length)}${omitted}` : safe;
}

export function evidenceSummary(input: ReviewEvidence, redact: (text: string) => string) {
  const { candidate, plan, stages } = validateReviewEvidence(input, redact);
  const clip = (text: string | undefined) => text === undefined ? undefined : boundedText(text, redact, 300);
  return {
    candidate: { packageName: clip(candidate.packageName), currentVersion: clip(candidate.currentVersion), targetVersion: clip(candidate.targetVersion) },
    plan: { breakingChanges: plan.breakingChanges.slice(0, 10).map(clip), affectedFiles: plan.affectedFiles.slice(0, 15).map(clip) },
    stages: stages.flatMap(stage => stage ? [{ ...stage, probeTestsPassed: !!input.probeManifest && stage.probeTestsPassed,
      normalizedDiffSummary: boundedText(stage.normalizedDiffSummary, redact, 1400) }] : []),
    sonarIssues: input.sonarIssues?.slice(0, 8).map(({ rule, severity, component, line, message }) =>
      ({ rule: clip(rule), severity: clip(severity), component: clip(component), line: Number.isSafeInteger(line) ? line : undefined, message: clip(message) })),
  };
}

export function fitPacket<T extends object>(header: T, excerpts: readonly string[], optional: Record<string, unknown> = {}, limit = 28_000) {
  const selected: string[] = [];
  const packet = { ...header, excerpts: selected, omitted: false };
  if (JSON.stringify(packet).length > limit) throw new Error('Required evidence exceeds budget');
  const details: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(optional)) {
    if (JSON.stringify({ ...packet, ...details, [key]: value }).length <= limit) details[key] = value;
    else packet.omitted = true;
  }
  for (const excerpt of excerpts) {
    selected.push(excerpt);
    if (JSON.stringify({ ...packet, ...details }).length > limit) { selected.pop(); break; }
  }
  packet.omitted ||= selected.length < excerpts.length;
  return { ...packet, ...details };
}

const lockfiles = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml']);
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color', '--find-renames', '--ignore-submodules=none'];

function changedEntries(raw: string) {
  const fields = raw.split('\0').slice(0, -1);
  const entries: string[][] = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    const count = status?.startsWith('R') || status?.startsWith('C') ? 2 : 1;
    entries.push(fields.slice(index, index + count));
    index += count;
  }
  return entries;
}

export async function collectBoundedReviewPacket(input: ReviewerGateInput, snapshot: ReviewSnapshot, redact = reviewRedactor(input)) {
  if (!isCommit(input.baseRef) || !isCommit(snapshot.head) || !await reviewSnapshotMatches(snapshot)) throw new Error('Checkout changed');
  const { cwd, head, probe } = snapshot;
  const range = [input.baseRef, head, '--'];
  const options = [literalCapture, 'diff', ...diffFlags];
  const files = await inspectGit(cwd, [...options, '--name-status', '-z', ...range], 64_000);
  const stats = await inspectGit(cwd, [...options, '--stat', '--stat-count=30', ...range], 16_000);
  const entries = changedEntries(files);
  const paths = entries.flat();
  // A verified upgrade must have an observable diff. Probe metadata and Sonar issue details are optional.
  if (!paths.length || !files.endsWith('\0') || !stats.trim()) throw new Error('Required diff evidence unavailable');
  const eligible = entries.filter((entry) => !entry.some((file) => lockfiles.has(basename(file).toLowerCase())));
  const excerpts: string[] = [];
  let remaining = 12_000;
  for (const entry of eligible.slice(0, 20)) {
    if (remaining < 100) { excerpts.push(omitted); break; }
    const patch = await inspectGit(cwd, [...options, '--no-renames', '--no-prefix', ...range, ...entry], 48_000);
    const excerpt = patch ? boundedText(patch, redact, Math.min(remaining, 2000)) : omitted;
    excerpts.push(excerpt);
    remaining -= excerpt.length;
  }
  if (eligible.length > 20) excerpts.push(omitted);
  const list = (paths: string[]) => paths.slice(0, 30).map((path) => boundedText(path, redact, 200));
  const { sonarIssues, plan, ...summary } = evidenceSummary(input, redact);
  const finalStage = summary.stages.at(-1);
  if (!passing(summary.stages[0], 'BASELINE_PASS', !!probe) || !finalStage || !passing(finalStage, 'CLEAN_UPGRADE', !!probe)) {
    throw new Error('Required stage evidence unavailable');
  }
  const requiredApprovalEvidence = `${finalStage.stage}: ${finalStage.classification}; ${probe
    ? 'existing suite and probe gate passed' : 'existing suite passed; no locked probe was run'}`;
  const packet = fitPacket({ ...summary, requiredApprovalEvidence, sonarStatus: input.sonarGate?.status === 'OK' ? 'OK' : undefined,
    verifiedHeadSha: head, probeSha256: probe?.probeSha256,
    files: list(paths), stats: boundedText(stats, redact, 1500),
    untracked: list(await untrackedFiles(cwd, probe)), filesOmitted: paths.length > 30 }, excerpts, { plan, sonarIssues });
  if (!await reviewSnapshotMatches(snapshot)) throw new Error('Checkout changed');
  return packet;
}

const literalCapture = '--literal-pathspecs';
