# NightShift Dependency Guardian

A TypeScript foundation for autonomous dependency migration and behavioral regression repair. The design uses Future AGI Omega for deterministic checkpointed orchestration, Tirion for headless engineering and fresh-context review, and SonarQube for risk inputs and PR quality gates. Tirion was used to build this foundation against Omega's published packages. See [SPEC.md](SPEC.md) for the three agents, locked-probe experiment, retry/WIP limits, and Draft PR policy.

## Setup

Use Node.js 22.18 or later. From PowerShell:

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd test
npm.cmd start -- status --dry-run
npm.cmd start -- discover --dry-run
npm.cmd start -- run --dry-run
```

Use `npm` instead of `npm.cmd` on Unix-like systems. Dry-run mode falls back to `repos.example.json` only when `repos.json` is absent. Copy `repos.example.json` to `repos.json` and replace the two sample repositories for regular config validation. To set future integration options, copy `.env.example` to `.env`; inherited environment variables override file values. The stubs do not require credentials.

Run `npm.cmd start -- discover` with real repository entries to query npm for outdated dependencies and audit advisories. Relative `localPath` entries are resolved from the Guardian project directory. Discovery does not install target dependencies or run their tests. It removes token, API-key, and secret environment variables from child processes. Use approved checkouts and registries: npm can still read npm configuration files, and audit sends dependency metadata to the configured registry.

Discovery writes prioritized candidates to `runs/<runId>/discovered.json`. On a repository failure it still saves successful results, identifies the failing repository, and exits nonzero. `discover --dry-run` only checks configuration.

The worktree manager uses `.worktrees/targets/` by default, outside target checkouts. Run its orphan cleanup at startup before scheduling work; serialize mutations for each target. Cleanup keeps live-owned, locked, or dirty worktrees and does not delete orphan branches. Explicit reset/removal can discard uncommitted files in a managed worktree, but will not reset or delete a branch with commits outside the base. Reconcile persisted workflow records before calling cleanup once resumable upgrade stages are implemented.

Each successful command records a JSON event in `runs/<runId>/events.jsonl`. Copy the printed run ID into `npm.cmd start -- resume <runId>` or `npm.cmd start -- report <runId>`. The latter writes `morning-report.md` beside the journal. `resume` inspects and records a stub event; it does not replay a workflow. No command in this foundation calls an LLM, installs target packages, invokes target tests, or creates a PR.

## Legacy demo: Test Gap Closer

An Omega agent team that finds functions in a codebase without tests (or with weak tests), writes real tests for them overnight, verifies the tests actually catch bugs, and opens clean pull requests.

## Project Structure

```
test-gap-closer/
├── package.json              # Project manifest and dependencies
├── index.mjs                # Main entry point
├── .env.example             # Environment variables template
├── .omega/                  # Omega runtime storage (auto-created)
├── runs/                    # Timestamped run logs
├── agents/
│   ├── gap-finder.mjs       # Agent that finds untested functions
│   └── test-writer.mjs      # Agent that writes tests for missing coverage
├── workflows/
│   └── crash-safe-workflow.mjs  # Checkpointed order-fulfilment-like workflow
└── schedules/
    └── nightly-schedule.json    # Cron schedule for nightly runs
```

## Setup

1. **Install dependencies**

   ```bash
   npm install
   ```

2. **Configure environment**

   ```bash
   cp .env.example .env
   # Edit .env with your model and API keys
   ```

3. **Target codebase**

   Place the codebase you want to analyze in the path specified by `TARGET_CODEBASE_PATH` in `.env`, or update the path in `index.mjs`.

4. **Run the project**

   ```bash
   # Run the Test Gap Closer once
   node index.mjs run

   # Run the crash-safe workflow demo
   node index.mjs crash-safe

   # Run the nightly scheduled agent
   node index.mjs nightly
   ```

## Agents

### GapFinder

Finds functions in the target codebase that don't have tests, or have weak tests (low coverage). Uses the Omega agent framework to analyze source files and report gaps.

### TestWriter

Writes real tests for the functions identified by GapFinder. Creates test files following the project's test framework conventions.

## Workflows

### Crash-Safe Workflow

Based on cookbook 39, this workflow:
- Saves a checkpoint after every superstep
- Can survive a SIGKILL mid-execution
- Resumes from the last saved checkpoint without repeating completed steps
- Uses idempotent operations (e.g., booking a courier with an idempotency key)

### Nightly Scheduled Agent

Based on cookbook 41, this agent:
- Runs on a cron schedule (default: daily at 02:00 UTC)
- Queues runs at most once per night using `lastRunAt` tracking
- Advances `lastRunAt` only after a successful run
- Persists progress to disk for restart recovery

## Logging

All runs write timestamped logs to the `runs/` folder. Each run creates a directory named with the ISO timestamp, containing:
- `log.txt` - Full transcript of the run
- `checkpoints.jsonl` - Checkpoint history (for crash-safe workflows)
- `progress.json` - Progress state at the time of the run

## Dependencies

- `@future-agi/omega-core` - Core SDK and runtime
- `@future-agi/omega-sdk` - Facade package
- `@future-agi/omega-memory` - Memory integration