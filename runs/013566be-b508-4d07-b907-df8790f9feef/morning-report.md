# NightShift Morning Report — 013566be-b508-4d07-b907-df8790f9feef

**RECOVERY\_REQUIRED** · Guardian recorded 21 unique candidates and attempted 13. 5 PRs are ready for review. 1 behavioral regression recorded; 0 verified as repaired. 16 candidates need attention. Run evidence may be incomplete.

## Run overview

- Started 2026-12-23T09:50:59.317Z · finished 2026-12-23T11:10:07.581Z \(UTC\)
- Wall-clock duration: 1h 19m 8s · Configured duration: 6h 0m 0s
- Stop reason: RECOVERY\_REQUIRED
- 1 repo scanned · 1 pass recorded · 0 zero-change passes
- Candidates discovered: 21 · Attempted: 13 · Completed: 7
- Skipped by memory: 0 · Skipped by WIP cap: 2

- **Unique candidates:** 21
- **Candidates attempted:** 13
- **Ready PRs:** 5
- **Behavioral regressions:** 1
- **Needs attention:** 16
- **Pipeline runs attempted:** 13
- **Retained drafts:** 0
- **Deferred:** 1
- **Failed upgrades:** 5
- **Capacity-limited:** 2
- **Pending or in progress:** 7
- **Silent regressions:** 0
- **Repairs verified:** 0
- **Recovery events:** 0
- **Local successes:** 0

## Behavioral regressions

### MailDev / mocha: 9.2.2 → 12.0.3

Behavioral regression; attribution requires suite and probe evidence.

| Check | A · Original | B · Raw upgrade | C · Repaired upgrade |
| --- | --- | --- | --- |
| Classification | Passed | Regression | Not recorded |
| Existing suite | passed | failed | Not recorded |
| Locked probe | not-run | not-run | Not recorded |
| Observation | Existing suite passed. | Not recorded | Not recorded |

- Affected behavior: Not recorded
- Clean install: Not recorded
- Probe integrity: Not recorded

## Ready for Review

### MailDev / dompurify: 3.1.6 → 3.5.2

**Ready for review** · [PR \#2](https://github.com/Huzefa-G-53/maildev/pull/2)

- SonarQube Gate: **OK · matches PR head** · analyzed 5611ae7f4d80 (5611ae7f4d80328c5aec2dcfb3d8b882100c8557) · PR head: 5611ae7f4d80328c5aec2dcfb3d8b882100c8557
- Probe SHA-256: not recorded
- IndependentReviewer verdict: NOISE\_FALSE\_POSITIVE \(recommends promotion, 0 blockers, 85% confidence\) — APPROVE
- Anti-cheat: passed
- Omega tokens: 13458 total
- 0 repair attempts · 5m 34s
- Final suite: passed; locked probe: not-run
- Clean install: Passed on verified head
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T09:51:07.849Z · last 2026-12-23T09:51:07.849Z
- Next: Reconcile the PR, SonarQube analysis, and review evidence before merging.

### MailDev / socket.io: 4.7.5 → 4.8.4

**Ready for review** · [PR \#3](https://github.com/Huzefa-G-53/maildev/pull/3)

- SonarQube Gate: **OK · matches PR head** · analyzed 60be203b3615 (60be203b36154de5da085bcfb881dd2db10e0263) · PR head: 60be203b36154de5da085bcfb881dd2db10e0263
- Probe SHA-256: not recorded
- IndependentReviewer verdict: NOISE\_FALSE\_POSITIVE \(recommends promotion, 0 blockers, 94% confidence\) — APPROVE
- Anti-cheat: passed
- Omega tokens: 10817 total
- 0 repair attempts · 4m 52s
- Final suite: passed; locked probe: not-run
- Clean install: Passed on verified head
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:29:47.895Z · last 2026-12-23T10:29:47.895Z
- Next: Reconcile the PR, SonarQube analysis, and review evidence before merging.

### MailDev / nyc: 17.0.0 → 18.0.0

**Ready for review** · [PR \#4](https://github.com/Huzefa-G-53/maildev/pull/4)

- SonarQube Gate: **OK · matches PR head** · analyzed a2b7ee1eecb1 (a2b7ee1eecb1ee08a0e714179049fa3d80510158) · PR head: a2b7ee1eecb1ee08a0e714179049fa3d80510158
- Probe SHA-256: not recorded
- IndependentReviewer verdict: NOISE\_FALSE\_POSITIVE \(recommends promotion, 0 blockers, 95% confidence\) — APPROVE
- Anti-cheat: passed
- Omega tokens: 7949 total
- 0 repair attempts · 4m 52s
- Analyst probe skipped: no grounded application behavior was identified for this probe.
- Final suite: passed; locked probe: not-run
- Clean install: Passed on verified head
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:38:21.313Z · last 2026-12-23T10:38:21.313Z
- Next: Reconcile the PR, SonarQube analysis, and review evidence before merging.

### MailDev / expect: 29.7.0 → 30.5.2

**Ready for review** · [PR \#5](https://github.com/Huzefa-G-53/maildev/pull/5)

- SonarQube Gate: **OK · matches PR head** · analyzed bc83531e17fb (bc83531e17fb2d1d50ec9e88ba8d490deeb117ae) · PR head: bc83531e17fb2d1d50ec9e88ba8d490deeb117ae
- Probe SHA-256: not recorded
- IndependentReviewer verdict: NOISE\_FALSE\_POSITIVE \(recommends promotion, 0 blockers, 78% confidence\) — APPROVE
- Anti-cheat: passed
- Omega tokens: 11848 total
- 0 repair attempts · 5m 20s
- Final suite: passed; locked probe: not-run
- Clean install: Passed on verified head
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:50:38.385Z · last 2026-12-23T10:50:38.385Z
- Next: Reconcile the PR, SonarQube analysis, and review evidence before merging.

### MailDev / jest-mock: 29.7.0 → 30.5.2

**Ready for review** · [PR \#6](https://github.com/Huzefa-G-53/maildev/pull/6)

- SonarQube Gate: **OK · matches PR head** · analyzed bed05efa7ccc (bed05efa7cccf6e56bfb3abfd3fb48f291cd813f) · PR head: bed05efa7cccf6e56bfb3abfd3fb48f291cd813f
- Probe SHA-256: not recorded
- IndependentReviewer verdict: NOISE\_FALSE\_POSITIVE \(recommends promotion, 0 blockers, 94% confidence\) — APPROVE
- Anti-cheat: passed
- Omega tokens: 6986 total
- 0 repair attempts · 4m 21s
- Final suite: passed; locked probe: not-run
- Clean install: Passed on verified head
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T11:00:59.121Z · last 2026-12-23T11:00:59.121Z
- Next: Reconcile the PR, SonarQube analysis, and review evidence before merging.

## Needs Your Attention

### MailDev / nodemailer: 6.9.14 → 11.1.0

**Quarantined · Analyst failed before engineering** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: not recorded
- Omega tokens: 16538 total
- 0 repair attempts · 7m 56s
- Analyst: MODEL\_TIMEOUT \(behavioral-probe, local timeout\): The Analyst model request exceeded its local or upstream time limit.
- Final suite: Not recorded; locked probe: Not recorded
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T09:56:46.895Z · last 2026-12-23T09:56:46.895Z
- Next: Check the recorded Analyst failure before admitting this upgrade to a new shift.

### MailDev / mocha: 9.2.2 → 12.0.3

**Aborted by anti-cheat** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: failed
- Omega tokens: 7676 total
- 1 repair attempt · 3m 49s
- FORBIDDEN\_PATH\_MODIFIED: Blocked by anti-cheat verification
- Final suite: failed; locked probe: not-run
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:04:58.939Z · last 2026-12-23T10:04:58.939Z
- Next: Restore the protected checks and rerun against the original locked probe.

### MailDev / http-proxy-middleware: 3.0.3 → 4.2.2

**Deferred · passing suite output changed without a confirmed regression** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: passed
- Omega tokens: 12084 total
- 0 repair attempts · 4m 9s
- Analyst probe skipped: no grounded application behavior was identified for this probe.
- Final suite: passed; locked probe: not-run
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:08:53.627Z · last 2026-12-23T10:08:53.627Z
- Next: Reproduce the suite output change or add a locked probe before retrying.

### MailDev / compression: 1.7.4 → 1.8.2

**Quarantined · Analyst failed before engineering** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: not recorded
- Omega tokens: 9973 total
- 0 repair attempts · 6m 36s
- Analyst: MODEL\_TIMEOUT \(behavioral-probe, local timeout\): The Analyst model request exceeded its local or upstream time limit.
- Final suite: Not recorded; locked probe: Not recorded
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:16:47.068Z · last 2026-12-23T10:16:47.068Z
- Next: Check the recorded Analyst failure before admitting this upgrade to a new shift.

### MailDev / smtp-server: 3.13.4 → 3.23.1

**Quarantined · Analyst failed before engineering** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: not recorded
- Omega tokens: 10672 total
- 0 repair attempts · 5m 49s
- Analyst: PROBE\_VALIDATION\_FAILED \(behavioral-probe\): The behavioral probe was invalid or did not pass verification.
- Final suite: Not recorded; locked probe: Not recorded
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:23:41.859Z · last 2026-12-23T10:23:41.859Z
- Next: Check the recorded Analyst failure before admitting this upgrade to a new shift.

### MailDev / commander: 12.1.0 → 15.1.0

**Quarantined · Analyst failed before engineering** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: not recorded
- Omega tokens: 11351 total
- 0 repair attempts · 7m 1s
- Analyst: MODEL\_TIMEOUT \(behavioral-probe, local timeout\): The Analyst model request exceeded its local or upstream time limit.
- Final suite: Not recorded; locked probe: Not recorded
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:43:19.094Z · last 2026-12-23T10:43:19.094Z
- Next: Check the recorded Analyst failure before admitting this upgrade to a new shift.

### MailDev / mime: 2.4.4 → 4.1.2

**Recovery required** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: not recorded
- Omega tokens: 6253 total
- 0 repair attempts · 4m 41s
- Final suite: Not recorded; locked probe: Not recorded
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T11:05:26.264Z · last 2026-12-23T11:05:26.264Z
- Next: Preserve the checkout and reconcile the interrupted run before retrying.

### MailDev / express: 4.21.2 → 5.3.0

**Deferred** · No PR link recorded

- SonarQube Gate: **Not recorded** · PR head: not recorded
- Probe SHA-256: not recorded
- IndependentReviewer verdict: not recorded \(promotion recommendation not recorded, blocker count not recorded\) — Not reviewed
- Anti-cheat: not recorded
- Omega tokens: 14804 total
- 0 repair attempts · 3m 33s
- Analyst: Express 4.21.2 to 5.3.0 is a major framework upgrade; release evidence is incomplete and lacks the 5.0.0 major boundary notes required to confirm breaking changes, and 3 advisories have no details available. Node v22.24.0 satisfies express engines &gt;=18.0.0, so the blocker is the missing major-release evidence and unresolved security advisory review, not the Node runtime.
- Final suite: Not recorded; locked probe: Not recorded
- Clean install: Not recorded
- Probe integrity: Not recorded
- Seen 1 time · first 2026-12-23T10:13:08.040Z · last 2026-12-23T10:13:08.040Z
- Next: Review the recorded deferral and retry only when its prerequisite is met.
- maildev / jsdom: 24.1.1 → 31.3.0 · WIP\_LIMIT · Free PR capacity and retry this candidate.
- maildev / jest: 29.7.0 → 30.5.2 · WIP\_LIMIT · Free PR capacity and retry this candidate.
- maildev / sass: 1.77.8 → 2.3.0 · PENDING · Resume the pending candidate when the shift can continue.
- maildev / iconv-lite: 0.5.0 → 0.7.3 · PENDING · Resume the pending candidate when the shift can continue.
- maildev / async: 3.2.3 → 3.2.6 · PENDING · Resume the pending candidate when the shift can continue.
- maildev / cors: 2.8.5 → 2.8.6 · PENDING · Resume the pending candidate when the shift can continue.
- maildev / nodemon: 3.1.4 → 3.1.14 · PENDING · Resume the pending candidate when the shift can continue.
- maildev / standard: 17.1.0 → 17.1.2 · PENDING · Resume the pending candidate when the shift can continue.

## Local results — not published

No local-only successes recorded.

## SonarQube remediation

- **MailDev / dompurify: 3.1.6 → 3.5.2:** OK · matches PR head · 5611ae7f4d80328c5aec2dcfb3d8b882100c8557
  - Prior analysis and issue resolution not recorded.

- **MailDev / socket.io: 4.7.5 → 4.8.4:** OK · matches PR head · 60be203b36154de5da085bcfb881dd2db10e0263
  - Prior analysis and issue resolution not recorded.

- **MailDev / nyc: 17.0.0 → 18.0.0:** OK · matches PR head · a2b7ee1eecb1ee08a0e714179049fa3d80510158
  - Prior analysis and issue resolution not recorded.

- **MailDev / expect: 29.7.0 → 30.5.2:** OK · matches PR head · bc83531e17fb2d1d50ec9e88ba8d490deeb117ae
  - Prior analysis and issue resolution not recorded.

- **MailDev / jest-mock: 29.7.0 → 30.5.2:** OK · matches PR head · bed05efa7cccf6e56bfb3abfd3fb48f291cd813f
  - Prior analysis and issue resolution not recorded.

## Recovery and reliability

Times are UTC. Recorded wall-clock duration includes interruption gaps.

- **09:51** · DISCOVERY\_COMPLETED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): DISCOVERY\_COMPLETED
- **09:51** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **09:56** · PROMOTED\_READY (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): PROMOTED\_READY
- **09:56** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:04** · ANALYST\_FAILED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): ANALYST\_FAILED
- **10:04** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:08** · CHEAT\_ABORT (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): CHEAT\_ABORT
- **10:08** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:13** · DEFERRED\_UNEXPLAINED\_OUTPUT (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): DEFERRED\_UNEXPLAINED\_OUTPUT
- **10:13** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:16** · DEFERRED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): DEFERRED
- **10:16** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:23** · ANALYST\_FAILED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): ANALYST\_FAILED
- **10:23** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:29** · ANALYST\_FAILED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): ANALYST\_FAILED
- **10:29** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:34** · PROMOTED\_READY (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): PROMOTED\_READY
- **10:34** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:38** · SKIPPED\_WIP (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): SKIPPED\_WIP
- **10:38** · WIP\_LIMIT (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): WIP\_LIMIT
- **10:38** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:43** · PROMOTED\_READY (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): PROMOTED\_READY
- **10:43** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:50** · ANALYST\_FAILED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): ANALYST\_FAILED
- **10:50** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **10:56** · PROMOTED\_READY (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): PROMOTED\_READY
- **10:56** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **11:00** · SKIPPED\_WIP (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): SKIPPED\_WIP
- **11:00** · WIP\_LIMIT (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): WIP\_LIMIT
- **11:00** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **11:05** · PROMOTED\_READY (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): PROMOTED\_READY
- **11:05** · UPGRADE\_STARTED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): UPGRADE\_STARTED
- **11:10** · RECOVERY\_REQUIRED (6eb62308-7c5a-4dc2-b1f9-71172c4be13a): RECOVERY\_REQUIRED
- **11:10** · RECOVERY\_REQUIRED (013566be-b508-4d07-b907-df8790f9feef): RECOVERY\_REQUIRED

## Agent activity and resource usage

- 1 repair attempt across identified pipeline runs.
- IndependentReviewer ran on 5 recorded final reviews.
- Omega: 58819 prompt · 6147 completion · 151989 total tokens reported.
- Per-agent timings, call counts and Tirion token usage are not recorded.
- Cost: not recorded
