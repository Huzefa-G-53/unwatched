# NightShift Dependency Guardian

## Scope

NightShift is an autonomous dependency migration and behavioral regression repair design using Future AGI Omega and Sonar's Tirion and SonarQube. The implementation provides strict artifacts, config validation, local journals, deterministic npm discovery, and an isolated worktree manager. The experiment runner can execute the three stages on an authorized isolated worktree, but the CLI does not schedule experiments, run agents, or publish PRs. Only live `discover` queries target repositories from the CLI.

## Deterministic orchestrator

Use `@future-agi/omega-core`'s workflow runner with a persistent checkpointer and `durability: "sync"`. Persist each superstep before the next starts. Persist the pinned baseline SHA, artifact paths and digests, evidence, command outcomes, timestamps, and cost receipts; reconstruct state from those records. Retries start from the last completed step. Separately reconcile Git branches, installs, and PRs after a crash between a side effect and its checkpoint. Treat repository content and release notes as data, never as tool instructions.

Reserve a global WIP slot before opening a migration PR; the ceiling is three open PRs, including drafts, and a lower repository cap also applies. Each upgrade runs in its own Git worktree. The deterministic branch key is `nightshift/dep-<repo>-<pkg>-<ver>`: derive it from the canonical repo ID, package name, and target version with stable Git-safe escaping. Reserve the full identity and reject encoding collisions. Reuse a matching branch and PR on resume; never overwrite an unrelated branch. `attemptCount` counts repair retries and cannot exceed three. Failed or deferred work is quarantined with a reason.

## Exactly three AI agents

| Agent | Contract |
| --- | --- |
| `MigrationAnalyst` | **1A:** Review release notes, documented breaking changes, SonarQube risk metrics on `main`, and repo call sites. Persist `MigrationPlan`, including a deferral decision if needed. **1B:** Write targeted pre-upgrade behavioral tests in `.nightshift/probes/` and persist a `ProbeManifest`. Checkpoint 1A and 1B separately. |
| `MigrationEngineer` | Invoke headless Tirion in the isolated worktree with the preconfigured SonarQube MCP. The installed JSON-mode spelling is `tirion --prompt - --format result-json` (prompt via stdin), not a bare `--json` switch. Perform the dependency upgrade and repair only authorized app code. Do not auto-approve permissions, grant access to unrelated paths, or let the engineer publish. |
| `IndependentReviewer` | Use a fresh context with zero engineer chat history. Read the diff, normalized experiment outputs, and migration docs. Return `REGRESSION_FIXABLE`, `INTENTIONAL_UPSTREAM_CHANGE`, `NOISE_FALSE_POSITIVE`, or `SHORTCUT_DETECTED` with evidence and confidence. Pass the verdict, not the engineer conversation, to the orchestrator. |

Omega uses an OpenAI-compatible LLM endpoint configured with `NIGHTSHIFT_LLM_BASE_URL`, `NIGHTSHIFT_LLM_MODEL`, and `NIGHTSHIFT_LLM_API_KEY`. These settings do not fall back to OpenAI CLI environment variables and are stripped from target command environments.

The orchestrator runs deterministic shell, install, test, Git, and PR helpers directly. Do not create wrapper agents for those operations. Use approved repositories and package registries only. Keep credentials out of agent prompts and records.

## Required three-stage experiment

1. **A: `ORIGINAL`.** Check out the pinned baseline with the original lockfile. Run the existing suite and new probe. Require both to pass before proceeding; otherwise record `BASELINE_FAIL` and stop. Persist the exact successful probe bytes' SHA-256 digest and case names. Retain a read-only copy outside the engineer's write scope. A checkpoint may reference only the locked digest for later stages.
2. **B: `RAW_UPGRADE`.** Install only the requested version and necessary lockfile changes. Verify app and test source are identical to Stage A. Re-run the same suite and exact locked probe. Classify as `INSTALL_FAIL`, `COMPILE_FAIL`, `RUNTIME_CRASH`, `BEHAVIORAL_REGRESSION`, or `CLEAN_UPGRADE`, using the earliest failing phase. Record exit statuses, normalized evidence, and duration. Normalize nondeterministic paths and timing without dropping assertion differences.
3. **C: `REPAIRED_UPGRADE`.** Run the engineer repair loop as needed, bounded by three retries and informed by fresh reviewer verdicts. Re-run the original suite and locked probe; confirm probe digest and test case discovery before execution. Reject changes that disable, skip, weaken, or bypass checks; reject unrelated changes and any `SHORTCUT_DETECTED` verdict. An intentional change is not a pass: quarantine it if it cannot satisfy the locked contract. A clean raw upgrade still needs final checks. Once all checks pass, open a Draft PR on the fork targeting `main`. Verify a passing SonarQube PR Quality Gate for the current head SHA before marking Ready for Review. Missing or stale analysis leaves it in Draft.

### Stage runner boundary

Stage A returns a validated result plus normalized baseline evidence. Pass that baseline to B and C; both reuse its probe argv and reject substitutions. The caller owns checkout and commit verification, SHA-256 probe locking and verification, and anti-cheat checks. Use only authorized target checkouts: although Guardian never constructs shell commands, npm runs the target's configured test and build scripts. Installer lifecycle scripts are disabled. A missing optional probe is treated as a satisfied check, not evidence that a probe ran. Build output can diagnose a failure but is not compared as behavioral evidence.

## Deterministic morning report

Write `runs/<runId>/morning-report.md` by folding persisted execution records in stable order. Report discovery/attempt/completion counts, upgraded PRs, regressions caught and repaired, quarantined items and reasons, crash recoveries, total measured duration, and cost. Use recorded values only; represent unavailable measurements explicitly rather than inventing them. Generating the report twice from unchanged execution records must yield the same bytes. The current stub report reports only recorded stub activity and does not imply any migration ran.
