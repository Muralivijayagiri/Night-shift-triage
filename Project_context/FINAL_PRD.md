# PRD: Automated GitHub Issue Triage & Sandbox Verification Crew
**Hackathon:** WeMakeDevs Night Shift (Sonar x Future AGI)  
**Deadline:** Dec 23, 2026, 11:59 PM IST  
**Runtime Platform:** Windows 11, Node.js v20+ LTS

## 1. Objective
Unattended 3-agent Node.js daemon orchestrated with **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`). Polls GitHub issues every 15 minutes for 6+ hours (24+ cycles), classifies issues into 6 categories, reproduces pure Node.js/API bugs in a fresh isolated Windows temp sandbox, and writes `MORNING_REPORT.md` plus a single GitHub briefing issue—with atomic state persistence and crash recovery.

## 2. Triage Taxonomy (6 Categories)

### Routed to Stage 2 Sandbox
1. **Runtime/Logic Bug (`bug`):** Pure Node.js function, class, or module throws an unhandled exception (`TypeError`, `ReferenceError`, `RangeError`) or returns an objectively wrong result on valid/edge-case input.
2. **API/Route Bug (`bug`):** HTTP endpoint (Express, Fastify, Next.js API, etc.) crashes or returns an unhandled `500` on a specific request payload, query parameter, or header.

### Stopped at Stage 1 (Never Routed to Sandbox)
3. **Duplicate (`duplicate`):** Same root cause as an existing `open` or `closed` issue (including issues triaged earlier in the same polling cycle). Action: label `duplicate`, comment referencing `#original_issue`, stop.
4. **Underspecified (`needs-info`):** Missing reproducible inputs, error logs, endpoint paths, or function names. Action: label `needs-info`, comment requesting missing details, park until a non-bot user adds a new comment.
5. **Out-of-Scope (`out-of-scope`):** Requires browser/UI/CSS rendering, mobile emulator (Android/iOS), Docker container, external database (Postgres/Redis/MongoDB/Mongoose), or paid third-party API credentials. Action: label `out-of-scope`, comment explaining Node.js/API-only scope, stop.
6. **Non-Bug (`non-bug`):** Feature requests, documentation edits, general questions, or spam. Action: label `non-bug`, stop.

## 3. Core Requirements
- **Polling & Shift:** Run immediately (`t = 0`), then every **15 minutes** for >=6 hours (24+ cycles). Cap cold-boot triage at **5 issues**.
- **Filters:** Exclude Pull Requests (`!item.pull_request`), issues labeled `night-shift-report`, and issues already completed in `checkpoint.json` (except `needs-info` with new human comments).
- **Idempotency:** Check existing issue comments for bot marker `<!-- omega-triage-bot -->` before posting. Store `reportIssueNumber` in `checkpoint.json` so only one morning briefing issue is opened.
- **Fresh Sandbox Isolation:** Clone a fresh `--depth 1` repo into `os.tmpdir()/sandbox-<issueNumber>-<timestamp>` per issue. Never reuse or pull into a prior sandbox.
- **Windows Execution Safety:** Use `npm.cmd` (or `process.platform === 'win32' ? 'npm.cmd' : 'npm'`) with `child_process.execFile`. Enforce timeouts (clone/install/test) and kill timed-out process trees with `taskkill /pid <pid> /T /F`.
- **Crash Recovery:** On boot, sweep orphaned `sandbox-*` folders in `os.tmpdir()`. If `activeJob !== null`, log `[CRASH_RECOVERY]`, append to `crashRecoveries`, and restart that issue from `CLONING_SANDBOX`.
- **Resilience Test:** Pass a mid-reproduction `taskkill /F` + restart with zero corrupted JSON and zero duplicate GitHub comments.

## 4. Deliverables
- Public GitHub repository URL (`main` branch).
- Passing SonarQube Cloud Quality Gate badge/link.
- `runs/night-shift.log` (>=6 hours continuous execution).
- Generated `MORNING_REPORT.md` + GitHub briefing issue.
- <=3-minute demo video and feedback form.

## 5. Out of Scope (Strict MVP)
- Headless browser UI/CSS/layout testing (Playwright/Puppeteer) and mobile emulators (Android Studio/Xcode).
- Docker-in-Docker or external database provisioning (Postgres, Redis, MongoDB/Mongoose) inside the sandbox.
- Automatically opening Pull Requests or pushing code fixes to `main`.
- Modifying existing repository source files during reproduction.
