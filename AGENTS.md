# NightShift development workflow

This branch builds **nightshift-dep-guardian**, a Node.js 22.18+ ESM and strict TypeScript project. [SPEC.md](SPEC.md) is the architecture contract. The `src/` foundation is separate from the older Test Gap Closer demo, which is not part of the new runtime.

## Non-negotiable runtime design

- Use a deterministic `@future-agi/omega-core` workflow, durable storage, and `durability: "sync"` checkpoints after every superstep. Pin each baseline commit and use an isolated Git worktree per upgrade. Permit at most three repair retries and three open migration PRs globally, with each repository's lower cap also enforced. Reconcile existing effects using `nightshift/dep-<repo>-<pkg>-<ver>` before creating another branch or PR.
- Exactly three AI agents: `MigrationAnalyst` (checkpointed plan 1A and probes 1B), `MigrationEngineer` (headless Tirion JSON with SonarQube MCP inside the worktree), `IndependentReviewer` (fresh context; no engineer chat history). Shell commands and Git/PR actions are deterministic operations, not extra agents.
- Execute `ORIGINAL`, `RAW_UPGRADE`, and `REPAIRED_UPGRADE` in order. Stage A locks the baseline-passing probe with SHA-256. Stage B changes the dependency and lockfile but not app code. Stage C must pass existing tests, the locked probe, and anti-cheat diff checks before a Draft PR. Target the fork's `main`; require a passing SonarQube PR gate on the current head before marking Ready for Review. Build the morning report from persisted records, not agent prose.

## Isolate and split

- Read-only work stays in the current checkout. Isolate edits with `/new-feature`, reusing only a task-owned worktree, otherwise branching from `origin/main` under ignored `.worktrees/`. Check PR overlap and dirty paths when available. Do not alter another checkout, reuse its runtime resources, or commit, push, post, or merge without approval.
- For independent work use Tirion `delegate` with `background: true`, scoped `allowed_paths`, and `isolation: 'worktree'` for approved writers. Use non-overlapping paths and keep contracts and integration with the parent. Use `task_output` with `until: 'any'` and `delegate_review` for independent read-only review. Without commit approval, prefer read-only delegation and parent-applied fixes. These development helpers are separate from the three runtime agents.

## Build and verify

- Keep `src/contracts/` pure, `src/config/` responsible for loading config, `src/runs/` responsible for local records, and CLI commands thin. Apply `/code-structure` before changing those boundaries. Strict TypeScript only: no `any`, no unused symbols, small focused functions and validation at trust boundaries. Runtime npm packages are limited to `@future-agi/omega-core`, `@future-agi/omega-sdk`, and `@future-agi/omega-memory`; dev packages are limited to `typescript`, `tsx`, `vitest`, and `@types/node`. Never install from `@omega`.
- Run `npm.cmd ci`, `npm.cmd run build`, `npm.cmd test`, and `git diff --check` on Windows as applicable. Capture reproducible runtime evidence using `/evidence-driven-testing` and `/before-and-after`; use synthetic inputs and keep evidence under ignored `.artifacts/`. Never upload project evidence or include secrets in receipts. For skill edits use `tirion skills validate --portable --path .tirion/skills` when adapters are present.

## Review and finish

- Use `/greploop` for bounded review, `/greploop-apps` only for an authorized alternate Greptile route, and native read-only review otherwise. Verify the exact branch/PR with `/sonarqube` using the existing binding (`Huzefa-G-53_unwatched` for this project). An unanalysed diff or green `main` baseline is not a pass for a change. Never weaken gates or change issue status to pass. Use `/unslop` for new human-facing prose.
- If publication is explicitly approved, rerun covering checks after integrating the latest base. Report checks run, failures and gaps. Keep rstack's preserved, local-only `.agents/skills/` snapshot out of Git; use the project adapters in `.tirion/skills/` when available.
