import { requireSafeTls } from '../config/tls-policy.js';
import { credentialRedactor } from '../agents/analyst-safety.js';
import type { MigrationPlan, ProbeManifest, StageExperimentResult, UpgradeCandidate } from '../contracts/schemas.js';
import { BRANCH_PREFIX } from '../engine/upgrade-identity.js';
import { readBoundedJson } from './bounded-json.js';

export interface GitHubRepository { owner: string; repo: string }
interface PrTarget extends GitHubRepository { pullNumber: number }
export interface GitHubPullRequest {
  number: number; nodeId: string; url: string; headSha: string; draft: boolean;
  headBranch: string; baseBranch: string; open: boolean;
}
interface LocatedPr extends GitHubPullRequest { body: string; sameRepository: boolean }
interface FindInput extends GitHubRepository { headBranch: string; idempotencyKey: string }
const endpoint = 'https://api.github.com';

function invalid(): never { throw new Error('Invalid GitHub PR data'); }
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown): string { return typeof value === 'string' ? value : invalid(); }
function bool(value: unknown): boolean { return typeof value === 'boolean' ? value : invalid(); }
function number(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : invalid();
}
const hasControl = (value: string) => /[\u0000-\u0020\u007f]/.test(value);
function oid(value: unknown): string {
  const sha = text(value);
  return sha.length === 40 && /^[a-f0-9]{40}$/.test(sha) ? sha : invalid();
}
export function validateGitHubRepository({ owner, repo }: GitHubRepository): void {
  if (hasControl(owner) || hasControl(repo) || !/^[a-z\d][a-z\d-]{0,38}$/i.test(owner) || owner.endsWith('-') || !/^[a-z\d_.-]{1,100}$/i.test(repo)
    || repo === '.' || repo === '..' || repo.toLowerCase().endsWith('.git')) invalid();
}
export function validateBranch(branch: string): string {
  if (hasControl(branch) || branch.length > 240 || !/^[a-z\d][a-z\d_./-]*$/i.test(branch) || branch.includes('..')
    || branch.split('/').some((part) => !part || part.startsWith('.') || part.endsWith('.') || part.endsWith('.lock'))) invalid();
  return branch;
}
function repoPath(target: GitHubRepository): string {
  validateGitHubRepository(target);
  return `/repos/${target.owner}/${target.repo}/pulls`;
}
function marker(key: string): string {
  if (hasControl(key) || !/^[a-z\d][a-z\d._/-]{0,239}$/i.test(key)) invalid();
  return `<!-- nightshift-idempotency-key: ${key} -->`;
}
function parsePr(raw: unknown, target: GitHubRepository, redact: (text: string) => string): LocatedPr {
  const pr = record(raw);
  const head = record(pr.head);
  const base = record(pr.base);
  const numberValue = number(pr.number);
  const fullName = `${target.owner}/${target.repo}`;
  const nodeId = text(pr.node_id);
  if (hasControl(nodeId) || !/^[a-z\d_+=/-]{1,200}$/i.test(nodeId) || redact(nodeId) !== nodeId) invalid();
  if (pr.state !== 'open' && pr.state !== 'closed') invalid();
  return { number: numberValue, nodeId, url: `https://github.com/${fullName}/pull/${numberValue}`, headSha: oid(head.sha),
    draft: bool(pr.draft), headBranch: validateBranch(text(head.ref)), baseBranch: validateBranch(text(base.ref)),
    open: pr.state === 'open', body: pr.body === null ? '' : text(pr.body),
    sameRepository: [head.repo, base.repo].every((repo) => repo !== null && text(record(repo).full_name).toLowerCase() === fullName.toLowerCase()) };
}
function publicPr({ body: _body, sameRepository: _sameRepository, ...pr }: LocatedPr): GitHubPullRequest { return pr; }

import { candidateBudget, candidateCheckpoint, combineSignals } from '../execution-budget.js';
import { remoteReadAttempt, retryRead, transientHttpRead } from './remote-read.js';

export function createGitHubPrClient({ token, fetchImpl = fetch }: { token: string; fetchImpl?: typeof fetch }) {
  const redact = credentialRedactor([token]);
  async function request(path: string, method = 'GET', payload?: object): Promise<unknown> {
    requireSafeTls();
    const message = 'GitHub PR request failed';
    const send = async (signal: AbortSignal) => {
      signal.throwIfAborted();
      const response = await fetchImpl(new URL(path, endpoint), { method, redirect: 'error', signal,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          ...(payload ? { 'Content-Type': 'application/json' } : {}) }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
      if (!response.ok) {
        const transient = method === 'GET' ? transientHttpRead(response, message) : undefined;
        void response.body?.cancel().catch(() => undefined);
        throw transient ?? new Error(message);
      }
      return readBoundedJson(response);
    };
    try {
      if (method === 'GET') return await retryRead(() => remoteReadAttempt(send, 15_000, message));
      candidateCheckpoint();
      return await send(combineSignals(AbortSignal.timeout(15_000), candidateBudget.getStore()?.signal)!);
    } catch { throw new Error(message); }
  }
  async function list(target: GitHubRepository, head?: string): Promise<LocatedPr[]> {
    const pulls = repoPath(target);
    const result: LocatedPr[] = [];
    for (let page = 1; page <= 20; page++) {
      const params = new URLSearchParams({ state: 'open', per_page: '100', page: String(page) });
      if (head) params.set('head', `${target.owner}:${validateBranch(head)}`);
      const data = await request(`${pulls}?${params}`);
      if (!Array.isArray(data) || data.length > 100) invalid();
      for (const raw of data) result.push(parsePr(raw, target, redact));
      if (data.length < 100) return result;
    }
    throw new Error('GitHub open PR list is incomplete');
  }
  async function transition(nodeId: string, operation: 'markPullRequestReadyForReview' | 'convertPullRequestToDraft', draft: boolean) {
    if (hasControl(nodeId) || !/^[a-z\d_+=/-]{1,200}$/i.test(nodeId) || redact(nodeId) !== nodeId) invalid();
    const response = record(await request('/graphql', 'POST', {
      query: `mutation NightShift($id: ID!) { ${operation}(input: {pullRequestId: $id}) { pullRequest { isDraft headRefOid } } }`,
      variables: { id: nodeId },
    }));
    if (response.errors !== undefined) invalid();
    const pr = record(record(record(response.data)[operation]).pullRequest);
    if (pr.isDraft !== draft) invalid();
    return { draft, headSha: oid(pr.headRefOid) };
  }
  async function getPullRequest(input: PrTarget): Promise<GitHubPullRequest> {
    const pr = parsePr(await request(`${repoPath(input)}/${number(input.pullNumber)}`), input, redact);
    if (!pr.sameRepository || pr.number !== input.pullNumber) invalid();
    return publicPr(pr);
  }
  return {
    async hasPullRequestByHead(input: GitHubRepository & { headBranch: string }): Promise<boolean> {
      const head = `${input.owner}:${validateBranch(input.headBranch)}`;
      const params = new URLSearchParams({ state: 'all', head, per_page: '1', page: '1' });
      const found = await request(`${repoPath(input)}?${params}`);
      if (!Array.isArray(found) || found.length > 1) invalid();
      return found.length > 0;
    },
    async findOpenPullRequestByHead(input: FindInput): Promise<GitHubPullRequest | null> {
      const match = marker(input.idempotencyKey);
      if (redact(match) !== match) invalid();
      const found = await list(input, input.headBranch);
      if (!found.length) return null;
      const pr = found[0];
      if (found.length !== 1 || !pr?.open || !pr.sameRepository || pr.headBranch !== input.headBranch || !pr.body.split(/\r?\n/).includes(match)) {
        throw new Error('GitHub branch conflicts with an open PR');
      }
      return publicPr(pr);
    },
    async listOpenNightShiftPullRequests(input: GitHubRepository & { branchPrefix?: string }): Promise<GitHubPullRequest[]> {
      const prefix = validateBranch(input.branchPrefix ?? BRANCH_PREFIX);
      return (await list(input)).filter((pr) => pr.open && pr.headBranch.startsWith(prefix)).map(publicPr);
    },
    getPullRequest,
    async createDraftPullRequest(input: GitHubRepository & { title: string; body: string; headBranch: string; baseBranch: string }): Promise<GitHubPullRequest> {
      const pr = parsePr(await request(repoPath(input), 'POST', { title: redact(input.title), body: redact(input.body),
        head: validateBranch(input.headBranch), base: validateBranch(input.baseBranch), draft: true }), input, redact);
      if (!pr.open || !pr.draft || !pr.sameRepository || pr.headBranch !== input.headBranch || pr.baseBranch !== input.baseBranch) invalid();
      return publicPr(pr);
    },
    async updatePullRequestBody(input: PrTarget & { body: string; expectedHeadSha?: string }): Promise<void> {
      const current = await getPullRequest(input);
      if (!current.open || !current.draft || (input.expectedHeadSha !== undefined && current.headSha !== input.expectedHeadSha)) invalid();
      await request(`${repoPath(input)}/${number(input.pullNumber)}`, 'PATCH', { body: redact(input.body) });
    },
    markPullRequestReadyForReview: ({ nodeId }: { nodeId: string }) => transition(nodeId, 'markPullRequestReadyForReview', false),
    convertPullRequestToDraft: ({ nodeId }: { nodeId: string }) => transition(nodeId, 'convertPullRequestToDraft', true),
    redact,
  };
}
export type GitHubPrClient = ReturnType<typeof createGitHubPrClient>;

export function buildMigrationPrBody(input: {
  candidate: UpgradeCandidate; migrationPlan: MigrationPlan; stages: readonly StageExperimentResult[]; probeManifest?: ProbeManifest;
  antiCheatPassed: boolean; sonarStatus?: 'OK' | 'ERROR' | 'NONE' | 'TIMEOUT'; reviewStatus?: 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES';
  blockingCodes?: readonly string[]; redact?: (text: string) => string;
}): string {
  const redact = credentialRedactor(Object.entries(process.env).filter(([key]) => /_(?:SECRET|TOKEN|API_KEY)$/i.test(key)).map(([, value]) => value));
  const clean = (text: string) => redact(input.redact?.(text) ?? text).replaceAll(/[^\P{C}\t]/gu, ' ').slice(0, 420)
    .replaceAll(/[&<>@`\[\]#*_\\]/g, (char) => `&#${char.charCodeAt(0)};`);
  const { candidate, migrationPlan } = input;
  const identity = marker(candidate.idempotencyKey);
  if (redact(input.redact?.(identity) ?? identity) !== identity) invalid();
  return [identity, '', `Upgrade **${clean(candidate.packageName)}** from ${clean(candidate.currentVersion)} to ${clean(candidate.targetVersion)}.`, '',
    '### Breaking changes', ...(migrationPlan.breakingChanges.length ? migrationPlan.breakingChanges.slice(0, 10).map((change) => `- ${clean(change)}`) : ['- None identified in the migration plan.']), '',
    '### Verification', ...input.stages.map(({ stage, classification, existingTestsPassed, probeTestsPassed }) =>
      `- ${stage}: ${classification}; suite ${existingTestsPassed ? 'passed' : 'not passed'}, probe ${!input.probeManifest ? 'not run' : probeTestsPassed ? 'passed' : 'not passed'}.`),
    ...(input.probeManifest ? [`- Locked probe SHA-256: ${input.probeManifest.probeSha256}`] : []),
    `- Anti-cheat: ${input.antiCheatPassed ? 'passed' : 'not passed'}.`, `- SonarQube PR gate: ${input.sonarStatus ?? 'pending'}.`,
    `- Independent review: ${input.reviewStatus ?? 'pending'}.`,
    ...(input.blockingCodes?.length ? [`- Blocking codes: ${input.blockingCodes.slice(0, 20).map(clean).join(', ')}.`] : []), '',
  ].join('\n');
}
