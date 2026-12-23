# NightShift live run evidence

This directory holds verbatim, secret-scanned copies of live runs against our MailDev fork (`https://github.com/Huzefa-G-53/maildev`, pinned baseline `7fa023ead9974e681550b0c31136f90545d6650a`). Original timestamps, run IDs, event ordering, and failures are preserved without modification.

HTML Morning Reports are omitted from Git to keep repository diffs focused on reviewable Markdown, JSON, and plain-text logs. All local copies under `runs/` match the original files byte-for-byte (verified by SHA-256) and passed exact-match scans against `.env` secrets, auth headers, tokens, email addresses, and user paths.

## Execution index

| Run | Role | Runner commit | Window (UTC) | Elapsed | Stop / status | Artifacts | MailDev PRs |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `98b092a4-5c0f-49fc-9ef2-ae92ad994e7e` | Original 6-hour unattended shift (pre-fix) | `a7755ab` | `2026-12-23T03:25:52.133Z` to `09:25:52.143Z` | `6h 00m 00.010s` manifest (`5h 59m 58.380s` log) | `DEADLINE` (14 passes) | [log](official-six-hour-20261223-085534.log), [overnight.json](98b092a4-5c0f-49fc-9ef2-ae92ad994e7e/overnight.json), [morning-report.md](98b092a4-5c0f-49fc-9ef2-ae92ad994e7e/morning-report.md), [morning-report.json](98b092a4-5c0f-49fc-9ef2-ae92ad994e7e/morning-report.json) | 0 |
| `9eeb6ac5-ffe0-410b-9713-cf40fc0a1934` | Post-fix single-package smoke test (`--only async`) | `cb059b3` | `2026-12-23T09:38:32.981Z` to `09:42:47.112Z` | `4m 14.131s` | `COMPLETED` | [shift.json](9eeb6ac5-ffe0-410b-9713-cf40fc0a1934/shift.json) | [PR #1](https://github.com/Huzefa-G-53/maildev/pull/1) |
| `013566be-b508-4d07-b907-df8790f9feef` | Post-fix live publishing shift | `cb059b3` | `2026-12-23T09:50:59.317Z` to `11:10:07.581Z` | `1h 19m 08.264s` | `RECOVERY_REQUIRED` (1 pass) | [log](official-final-20261223.log), [overnight.json](013566be-b508-4d07-b907-df8790f9feef/overnight.json), [morning-report.md](013566be-b508-4d07-b907-df8790f9feef/morning-report.md), [morning-report.json](013566be-b508-4d07-b907-df8790f9feef/morning-report.json) | [PR #2](https://github.com/Huzefa-G-53/maildev/pull/2), [PR #3](https://github.com/Huzefa-G-53/maildev/pull/3), [PR #4](https://github.com/Huzefa-G-53/maildev/pull/4), [PR #5](https://github.com/Huzefa-G-53/maildev/pull/5), [PR #6](https://github.com/Huzefa-G-53/maildev/pull/6) |

Note on [official-final-20261223.log](official-final-20261223.log): lines 1 to 12 record an operator-cancelled startup run (`0ae4f1a4-69f8-4803-9663-f85a4a057179`, `09:47:07.762Z` to `09:48:52.956Z`, `SHUTDOWN`) written to the same file before shift `013566be-b508-4d07-b907-df8790f9feef` started on line 13. Single-pass `--only` runs do not write a separate `.log` file or automatic Morning Report; [shift.json](9eeb6ac5-ffe0-410b-9713-cf40fc0a1934/shift.json) is the persisted run record for PR #1.

## Six-hour run duration accounting

In `98b092a4-5c0f-49fc-9ef2-ae92ad994e7e`, the configured policy was `durationMs: 21600000` (exact 6 hours, 15-minute pass interval, 5-minute admission margin).

- **Persisted shift state (`overnight.json` and `morning-report.json`):** `startedAt` is `2026-12-23T03:25:52.133Z` and `updatedAt`/`endedAt` is `2026-12-23T09:25:52.143Z`. Exact elapsed duration is `21,600,010 ms` (`6h 00m 00.010s`, `10 ms` past the 6-hour threshold).
- **Text log (`official-six-hour-20261223-085534.log`, 744 lines):** first line (`SHIFT_STARTED`) is `2026-12-23T03:25:53.974Z` and last line (`REPORT_WRITTEN`) is `2026-12-23T09:25:52.354Z`. First-to-last log line span is `21,598,380 ms` (`5h 59m 58.380s`), which is `1,620 ms` (`1.620s`) short of the six-hour threshold (`21,600,000 ms`).
- **Why persisted duration and log duration differ by `1.630s` (`1,630 ms`):** `src/workflows/overnight-shift.ts` records `startedAt` and writes `overnight.json` before emitting `SHIFT_STARTED` to the log (`1,841 ms` startup gap), then stops on the `DEADLINE` timer at `09:25:52.143Z` (`DEADLINE` logged at `09:25:52.151Z`, `REPORT_WRITTEN` at `09:25:52.354Z`, `211 ms` after `endedAt`). Net difference: `1,841 ms - 211 ms = 1,630 ms` (`1.630s`).

## What happened in the original 6-hour run vs after fixes

The original 6-hour run (`98b092a4`, on `a7755ab`) executed 14 passes across all 21 outdated MailDev dependencies (55 pipeline runs attempted, 153 skipped by memory cooldown) and reached `DEADLINE` cleanly with zero repository corruption and zero PRs.

- **Pass 1 breakdown:** 9 `DEFERRED`, 5 `ANALYST_FAILED` (`MODEL_TIMEOUT` at 90s), and 7 `DEFERRED_UNEXPLAINED_OUTPUT`.
- **Final dispositions across all 21 unique packages:** 12 `DEFERRED`, 8 `ANALYST_FAILED`, and 1 `DEFERRED_UNEXPLAINED_OUTPUT` (`standard`, retried 13 times).

Root causes diagnosed from that run and fixed before Runs 2 and 3 (on `cb059b3`, with later hardening on `main` at `e5a65e9`):

1. **Output normalization (`89d91fe`, `b6ab782`, `cb059b3`):** Three comparator defects were directly reproduced on live MailDev `npm test` runs (and on the `async` smoke test): unnormalized PIDs on Node warning lines, slight `nyc` `text-summary` count jitter across repeated runs, and Mocha 9's heavy checkmark `✔` (U+2714) on passing lines preventing timing-line normalization. Together these defects are the inferred cause of most clean-upgrade `DEFERRED_UNEXPLAINED_OUTPUT` results in `98b092a4`, though individual non-reproduced candidates in `98b092a4` (such as `http-proxy-middleware`, which still hit `DEFERRED_UNEXPLAINED_OUTPUT` in `013566be`) can also fail comparison for separate suite-output changes.
2. **Analyst timeouts and context (`cede1db`, `d1a79d9`, `b910b79`):** Raised the model timeout from 90s to 240s, stripped fenced JSON replies, supplied the Node version and `engines.node` to `MigrationAnalyst`, stopped deferring solely on pre-existing baseline Sonar findings, and quarantined failed probes instead of falling back to suite-only.
3. **SonarCloud polling and reviewer/engineer guardrails (`abcf3f0`, `20588f1`, `0556112`, `0baacc5`):** Read `commit.sha` while polling pending SonarCloud PR analyses, stated the reviewer promotion gate explicitly, blocked Tirion from editing test files, and reconciled recoverable `RECOVERY_REQUIRED` checkpoints when durable proof holds.
4. **Post-run hardening on `main` (`c1ee262`, `e5a65e9`):** Resolved two SonarCloud path-traversal findings in `scripts/dashboard.ts` and quarantined confirmed-stopped `permission-denied` Tirion repairs (`REPAIR_QUARANTINED`) so a shift continues to the next package instead of halting.

## Verified MailDev PRs

All six PRs below passed Stage A (`ORIGINAL`), Stage B (`RAW_UPGRADE`), anti-cheat verification, clean-install verification on the proposed head, `IndependentReviewer` approval (`0` blockers), and SonarQube Cloud PR Quality Gate `OK` on the exact PR head SHA before promotion to Ready for Review. All six ran against MailDev's existing test suite without generated behavioral probes (`probe: not-run`, `probeDigest: null`), matching their persisted receipts and GitHub PR descriptions. All six were merged into `Huzefa-G-53/maildev` `main`.

| PR | Package | Upgrade | Run | PR head SHA | Sonar PR gate | Reviewer | Repair attempts | Merge commit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [#1](https://github.com/Huzefa-G-53/maildev/pull/1) | `async` | `3.2.3 -> 3.2.6` | `9eeb6ac5` | `b5971df550c8a8a9853de4280302dae9458466a1` | `OK` (exact head) | `APPROVE` (95%) | 0 | `90f13b7` |
| [#2](https://github.com/Huzefa-G-53/maildev/pull/2) | `dompurify` | `3.1.6 -> 3.5.2` | `013566be` | `5611ae7f4d80328c5aec2dcfb3d8b882100c8557` | `OK` (exact head) | `APPROVE` (85%) | 0 | `1b5ac14` |
| [#3](https://github.com/Huzefa-G-53/maildev/pull/3) | `socket.io` | `4.7.5 -> 4.8.4` | `013566be` | `60be203b36154de5da085bcfb881dd2db10e0263` | `OK` (exact head) | `APPROVE` (94%) | 0 | `44c59de` |
| [#4](https://github.com/Huzefa-G-53/maildev/pull/4) | `nyc` | `17.0.0 -> 18.0.0` | `013566be` | `a2b7ee1eecb1ee08a0e714179049fa3d80510158` | `OK` (exact head) | `APPROVE` (95%) | 0 | `ead1c8a` |
| [#5](https://github.com/Huzefa-G-53/maildev/pull/5) | `expect` | `29.7.0 -> 30.5.2` | `013566be` | `bc83531e17fb2d1d50ec9e88ba8d490deeb117ae` | `OK` (exact head) | `APPROVE` (78%) | 0 | `5bc009d` |
| [#6](https://github.com/Huzefa-G-53/maildev/pull/6) | `jest-mock` | `29.7.0 -> 30.5.2` | `013566be` | `bed05efa7cccf6e56bfb3abfd3fb48f291cd813f` | `OK` (exact head) | `APPROVE` (94%) | 0 | `12f4dfe` |

Other notable outcomes in run `013566be`:

- `mocha` (`9.2.2 -> 12.0.3`): Stage B suite failed; Tirion ran repair attempt 1 (`80s`, exit code `1`), anti-cheat blocked publication with `FORBIDDEN_PATH_MODIFIED` (`CHEAT_ABORT`), and the shift continued.
- `express` (`4.21.2 -> 5.3.0`): `DEFERRED` due to missing 5.0.0 release notes and 3 advisories without details (Node v22.24.0 verified compatible).
- `jsdom` (`24.1.1 -> 31.3.0`) and `jest` (`29.7.0 -> 30.5.2`): `SKIPPED_WIP` when open PR capacity was full.
- `nodemailer`, `compression`, `commander`: `ANALYST_FAILED` (`MODEL_TIMEOUT` at 240s during 1B `behavioral-probe`); `smtp-server`: `ANALYST_FAILED` (`PROBE_VALIDATION_FAILED`). All four were quarantined safely.
- `http-proxy-middleware` (`3.0.3 -> 4.2.2`): `DEFERRED_UNEXPLAINED_OUTPUT`.
- `mime` (`2.4.4 -> 4.1.2`): Stage B failed; Tirion attempt 1 exited after `113.7s` with `transportFailure=permission-denied`, halting `013566be` with `RECOVERY_REQUIRED` on `cb059b3` (later handled by `REPAIR_QUARANTINED` in `e5a65e9`).

## Known limitations

- **Pre-fix 6-hour run vs post-fix publishing run:** Only `98b092a4` ran to the full 6-hour `DEADLINE`. The post-fix publishing shift `013566be` ran for `1h 19m 08s` before safely halting on `mime`.
- **No live merged Tirion code repair or generated behavioral probes:** All six merged MailDev PRs were clean upgrades (`0` repair attempts) verified using MailDev's existing test suite without generated behavioral probes (`probe: not-run`, as recorded in their persisted receipts and GitHub PR descriptions). Live Tirion repair attempts on `mocha` and `mime` were caught or failed as recorded above. The full interrupted-repair and crash-recovery cycle is verified offline with loopback fixtures via `npm run demo:pull-the-plug`.
- **NYC summary normalization (`b6ab782`):** After a passing Mocha footer, `normalizeNycCoverageSummary` normalizes the four `nyc` `text-summary` percentage and ratio lines so async coverage jitter does not trigger false `DEFERRED_UNEXPLAINED_OUTPUT` deferrals. As a trade-off, summary-only coverage drops can be classified as `RUNNER_NOISE`; test counts, per-file coverage tables, locked SHA-256 probes, anti-cheat checks, and SonarCloud PR gates remain strict.
- **Analyst 1B timeouts:** Behavioral probe generation still hit the 240s model timeout on `nodemailer`, `compression`, and `commander` and quarantined those packages.
- **Post-merge lockfile resync:** Merging six PRs branched from the same pinned MailDev baseline (`7fa023e`) required a follow-up `package-lock.json` resync commit (`c09f455`) on MailDev `main`.
