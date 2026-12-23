# NightShift Dependency Guardian

[![SonarQube Cloud Quality Gate on main](https://sonarcloud.io/api/project_badges/measure?project=Huzefa-G-53_unwatched&metric=alert_status)](https://sonarcloud.io/dashboard?id=Huzefa-G-53_unwatched&branch=main)

SonarQube Cloud Automatic Analysis checks `main` directly. This badge is separate from the exact-head PR gate NightShift requires on each target fork.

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

Set `NIGHTSHIFT_LLM_BASE_URL`, `NIGHTSHIFT_LLM_MODEL`, and `NIGHTSHIFT_LLM_API_KEY` for the OpenAI-compatible LLM endpoint used by Omega. NightShift does not fall back to the OpenAI CLI's environment. Set `GITHUB_TOKEN` for publishing and `SONAR_TOKEN` and `SONAR_ORG` for SonarQube Cloud. Keep credentials in local configuration, not in Git. Set `WIP_CAP` and `MAX_RETRIES` in `.env` to lower the defaults of three. `OMEGA_STATE_DIR` selects the checkpoint location. To override the ten-minute SonarQube polling deadline, set `$env:SONAR_POLL_TIMEOUT_MS` in the launching shell to a decimal millisecond value from `10000` to `1800000`.

## Commands

| Command | What it does |
| --- | --- |
| `npm start -- doctor` | Check local prerequisites without contacting remote services. |
| `npm start -- doctor --live` | Also check SonarQube authentication and configured project access. |
| `npm start -- discover --json` | List discovered candidates as JSON. |
| `npm start -- run` | Run one discovery and upgrade pass. |
| `npm start -- run --local-only` | Run a pass without publishing PRs or looking up upstream release notes. |
| `npm start -- run --local-only --public-release-research` | Also read public npm version metadata and GitHub release notes or version-pinned changelogs, without sending credentials or enabling publication. |
| `npm start -- run --duration 6h --interval 15m` | Run successive passes for up to six hours. |
| `npm start -- resume <runId>` | Reconcile an interrupted pass, or the last pass of an overnight run. |
| `npm start -- report [<runId>]` | Write Markdown, HTML, and JSON reports. Omit the ID for the latest shift, or supply an overnight ID to regenerate that aggregate report. |

Doctor marks checks it cannot prove as `UNVERIFIED`. A readable lockfile does not prove a clean `npm ci`; a matching Git remote does not prove push access. Doctor does not run target tests or send a repair or model request. Publishing runs require `GITHUB_TOKEN`, `SONAR_TOKEN`, and `SONAR_ORG` before discovery. Local-only and dry-run commands do not require those settings.

NightShift verifies npm test scripts only when npm resolves the checkout’s root package. Workspace-selected or ambiguous commands are reported as `UNVERIFIED` in doctor and are not run by the stage verifier. `workspaces=false` disables the all-workspaces setting; it does not cancel a separate workspace selector. Pass test-runner flags after npm’s `--` separator.

Keep TLS certificate verification enabled for live operations. Remove a `NODE_TLS_REJECT_UNAUTHORIZED=0` override from the environment that launches NightShift and reopen that session. If doctor reports that npm TLS is disabled, remove the effective `strict-ssl=false` or `npm_config_strict_ssl=false` override, or set it to `true` in the affected scope. Offline doctor remains available.

Use a single-pass `--dry-run` to inspect the queue without starting upgrades; `--duration` cannot be combined with `--dry-run`. Overnight durations accept whole seconds, minutes, or hours (`90s`, `30m`, `6h`), up to `24h`. The interval defaults to `15m`, and waits are capped at the remaining shift time. NightShift stops admitting new upgrades with less than five minutes left, but lets the current candidate reach a safe boundary. Ctrl+C requests the same graceful stop. Three consecutive infrastructure failures at the pass level stop the shift and produce a report with a nonzero exit status. An uncertain checkout stops scheduling immediately and remains available for recovery.

Use `run --only <package>` or `run --only <package@version>` to restrict the queue to one package, optionally at an exact target version. Scoped names such as `@scope/name@2.0.0` are supported.

Overnight runs write `runs/night-shift.log` and three report files under `runs/<runId>/`. Use `--log-file <path>` to select another `.log` file in `runs` or outside the config checkout, and `--output-dir <path>` to change the report directory. Neither can point into a target checkout. Startup cleanup preserves dirty, live, and durable run-owned worktrees.

## Pull-the-plug recovery

Public release research is opt-in per invocation. To allow it while resuming a local-only run, use `resume <runId> --local-only --public-release-research`. Completed planning checkpoints are not rerun. This option does not affect `doctor`.

Start with a local-only run against a disposable target. Record the run ID, then stop the process while an upgrade is active. For an overnight run, `PASS_STARTED` in the log records the pass ID. After the old process exits, run `npm start -- resume <runId>` and then `npm start -- report <runId>`. An overnight resume reconciles the last interrupted pass; it does not start a new six-hour window. If the result is `RECOVERY_REQUIRED`, keep the worktree and saved state for inspection. Do not force-remove the checkout or delete the receipts to make the run continue.

Run `npm run demo:pull-the-plug` for a credential-free demonstration. It uses a temporary Git repository and loopback HTTP fixtures, kills a Node repair process tree midway through a real regression repair, resumes once, and prints the chronological shift log and Morning Report. It does not contact external services or create a real PR.

NightShift will not recreate a checkout if it cannot verify that the recorded writer stopped or that the remote branch and PR are absent. On Windows, a missing launcher PID alone does not prove that its children stopped. The demo verifies the tree kill from its parent process; a normal same-boot CLI resume without that evidence keeps the checkout for inspection. Windows Fast Startup can preserve kernel uptime across Shutdown; use Restart for a full reboot. A live PID with no verifiable identity is left alone.

Offline verification:

```powershell
npm run build
npm test
git diff --check
```

## Live Run Evidence

NightShift was evaluated against our [MailDev fork](https://github.com/Huzefa-G-53/maildev).

| Execution | Duration | Result |
|---|---|---|
| Original unattended shift | 6h 00m 00.010s | 14 passes, 21 dependency candidates, 0 PRs |
| Post-fix smoke test | 4m 14s | 1 merged PR |
| Post-fix publishing shift | 1h 19m 08s | 5 merged PRs |

### Unattended execution

The original shift completed its configured six-hour window and reached `DEADLINE`. It exposed output-comparison defects and recurring model timeouts that prevented successful migration publication.

The persisted execution state records `21,600,010 ms`. The text log spans `1.62` seconds less than six hours because the scheduler records its start before emitting the first log event. The original timestamps are preserved.

[Six-hour run log](runs/official-six-hour-20261223-085534.log) · [Execution state](runs/98b092a4-5c0f-49fc-9ef2-ae92ad994e7e/overnight.json) · [Morning Report](runs/98b092a4-5c0f-49fc-9ef2-ae92ad994e7e/morning-report.md)

### Successful dependency migrations

Following fixes to output comparison, model execution budgets, agent instructions and SonarQube polling, subsequent live executions produced six merged dependency upgrades.

| Dependency | Upgrade | Pull request |
|---|---|---|
| async | 3.2.3 → 3.2.6 | [#1](https://github.com/Huzefa-G-53/maildev/pull/1) |
| dompurify | 3.1.6 → 3.5.2 | [#2](https://github.com/Huzefa-G-53/maildev/pull/2) |
| socket.io | 4.7.5 → 4.8.4 | [#3](https://github.com/Huzefa-G-53/maildev/pull/3) |
| nyc | 17.0.0 → 18.0.0 | [#4](https://github.com/Huzefa-G-53/maildev/pull/4) |
| expect | 29.7.0 → 30.5.2 | [#5](https://github.com/Huzefa-G-53/maildev/pull/5) |
| jest-mock | 29.7.0 → 30.5.2 | [#6](https://github.com/Huzefa-G-53/maildev/pull/6) |

All six passed their existing test suites, anti-cheat checks, independent review and SonarQube PR Quality Gates.

The publishing shift also blocked a prohibited file modification during a live Tirion repair attempt on Mocha and halted when a permission failure interrupted the mime migration.

[Publishing log](runs/official-final-20261223.log) · [Morning Report](runs/013566be-b508-4d07-b907-df8790f9feef/morning-report.md) · [SonarQube Cloud](https://sonarcloud.io/dashboard?id=Huzefa-G-53_unwatched&branch=main)

### Recovery and limitations

Run `npm run demo:pull-the-plug` to reproduce interrupted repair recovery using a temporary Git repository and controlled offline fixtures.

All six merged upgrades were clean migrations without application-code repairs or generated behavioral probes. The successful publishing executions occurred separately from the original six-hour shift.

See the [complete execution evidence](runs/README.md) for timestamps, verification records, failure analysis, coverage normalization trade-offs and known limitations.

## AI Tools & Models Disclosure

NightShift uses Tirion CLI for headless repairs and Tirion Desktop for development and review. Omega (`@future-agi/omega-*`) provides the agent and workflow runtime. SonarQube Cloud and its MCP server provide quality-gate and issue evidence; they do not replace the deterministic checks. Omega sends prompts to the operator's configured OpenAI-compatible LLM endpoint and model. OpenAI Codex, Google Antigravity, and AI assistants invoked through Tirion helped design, implement, test, and review this repository. The routed runtime model is not fixed by the project.
