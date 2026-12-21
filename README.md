# NightShift Dependency Guardian

NightShift checks configured JavaScript and TypeScript repositories for dependency upgrades. It tests each upgrade in an isolated Git worktree pinned to the original commit. Publishing runs leave a Draft PR unless automated verification and independent review both pass.

## How an upgrade works

1. **MigrationAnalyst** assesses the dependency change and prepares a behavioral probe. The probe must pass on the original checkout before NightShift locks it. A suite-only baseline is used when probe generation is legitimately skipped.
2. **MigrationEngineer** applies the dependency and lockfile upgrade, then uses headless Tirion to repair regressions within the configured retry limit. NightShift reruns the original checks and the locked probe and looks for forbidden changes before publishing.
3. **IndependentReviewer** starts in a fresh context, without the engineer's chat history. Deterministic checks run before its review. To mark a Draft PR Ready for Review, NightShift requires a passing SonarQube Cloud PR gate on the exact current head, checked again before promotion.

Omega runs the phases with synchronous checkpoints and an atomic tool journal. Completed phase receipts are reconciled on restart instead of repeating agents or remote effects. A `FileMemoryStore` cooldown avoids retrying recently deferred or failed upgrades across passes. The Morning Report shows outcomes, items needing attention, skips, wall time, and token usage where the provider reported it.

## Native Windows setup

Install Node.js 22.18 or later, npm, Git, and the Tirion CLI. Configure a SonarQube Cloud project for each target fork and bind the SonarQube MCP server in Tirion. The `sonarProjectKey` in each repository entry must match the project that analyzes pull requests opened against that fork. Configure headless Tirion permissions ahead of time; repairs fail rather than wait for an interactive approval.

From the NightShift checkout in PowerShell:

```powershell
npm ci
Copy-Item .env.example .env
Copy-Item repos.example.json repos.json
```

Edit `repos.json` to point at your clean local checkouts. Keep each repository's `id`, `name`, `repoUrl`, `localPath`, `baseBranch`, `testCommand`, `sonarProjectKey`, and `maxOpenPrs` fields. Use the GitHub fork URL as `repoUrl` for publication and set `baseBranch` to `main` for that workflow. `repos.example.json` contains two complete examples. Keep the NightShift `runs` and `.worktrees/targets` directories outside target checkouts.

Fill in `OMNIROUTE_BASE_URL`, `OMNIROUTE_MODEL`, and `OMNIROUTE_API_KEY` for Omega prompts; `GITHUB_TOKEN` for publishing; and `SONAR_TOKEN` and `SONAR_ORG` for SonarQube Cloud. Keep credentials in local configuration, not in Git. Set `WIP_CAP` and `MAX_RETRIES` in `.env` to lower the defaults of three. `OMEGA_STATE_DIR` selects the checkpoint location. To override the ten-minute SonarQube polling deadline, set `$env:SONAR_POLL_TIMEOUT_MS` in the launching shell to a decimal millisecond value from `10000` to `1800000`.

## Commands

| Command | What it does |
| --- | --- |
| `npm start -- doctor` | Validate local prerequisites. |
| `npm start -- doctor --live` | Run configured remote prerequisite checks. |
| `npm start -- discover --json` | List discovered candidates as JSON. |
| `npm start -- run` | Run one discovery and upgrade pass. |
| `npm start -- run --local-only` | Run a pass without publishing PRs. |
| `npm start -- run --duration 6h --interval 15m` | Run successive passes for up to six hours. |
| `npm start -- resume <runId>` | Reconcile an interrupted pass, or the last pass of an overnight run. |
| `npm start -- report [<runId>]` | Write Markdown, HTML, and JSON reports. Omit the ID for the latest shift, or supply an overnight ID to regenerate that aggregate report. |

Use a single-pass `--dry-run` to inspect the queue without starting upgrades; `--duration` cannot be combined with `--dry-run`. Overnight durations accept whole seconds, minutes, or hours (`90s`, `30m`, `6h`), up to `24h`. The interval defaults to `15m`, and waits are capped at the remaining shift time. NightShift stops admitting new upgrades with less than five minutes left, but lets the current candidate reach a safe boundary. Ctrl+C requests the same graceful stop. Three consecutive infrastructure failures at the pass level stop the shift and produce a report with a nonzero exit status. An uncertain checkout stops scheduling immediately and remains available for recovery.

Use `run --only <package>` or `run --only <package@version>` to restrict the queue to one package, optionally at an exact target version. Scoped names such as `@scope/name@2.0.0` are supported.

Overnight runs write `runs/night-shift.log` and three report files under `runs/<runId>/`. Use `--log-file <path>` to select another `.log` file in `runs` or outside the config checkout, and `--output-dir <path>` to change the report directory. Neither can point into a target checkout. Startup cleanup preserves dirty, live, and durable run-owned worktrees.

## Pull-the-plug recovery

Start with a local-only run against a disposable target. Record the run ID, then stop the process while an upgrade is active. For an overnight run, `PASS_STARTED` in the log records the pass ID. After the old process exits, run `npm start -- resume <runId>` and then `npm start -- report <runId>`. An overnight resume reconciles the last interrupted pass; it does not start a new six-hour window. If the result is `RECOVERY_REQUIRED`, keep the worktree and saved state for inspection. Do not force-remove the checkout or delete the receipts to make the run continue.

Offline verification:

```powershell
npm run build
npm test
git diff --check
```

## AI Tools & Models Disclosure

NightShift uses Tirion CLI for headless repairs and Tirion Desktop for development and review. Omega (`@future-agi/omega-*`) provides the agent and workflow runtime. SonarQube Cloud and its MCP server provide quality-gate and issue evidence; they do not replace the deterministic checks. OmniRoute routes Omega prompts to the model configured by the operator. OpenAI Codex and AI assistants invoked through Tirion helped design, implement, test, and review this repository. The routed runtime model is not fixed by the project.
