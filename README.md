# Test Gap Closer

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