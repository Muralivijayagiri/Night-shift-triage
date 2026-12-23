# WORKFLOWS.md

## 1. Issue State Machine
Every issue progresses through strictly ordered states stored in `checkpoint.json.issues[issueNumber].state`:

```text
PENDING -> TRIAGED -> SANDBOX_RUNNING -> VERIFIED -> REPORTED
```

| State | Owner | Transition Rule |
| :--- | :--- | :--- |
| `PENDING` | `watcher.js` | Fetched from GitHub (`open`, `!pull_request`, no `night-shift-report` label). Not yet in `checkpoint.json`, or in `needs-info` with `currentCommentCount > savedCommentCount`. |
| `TRIAGED` | `watcher.js` | LLM classified into 1 of 6 categories. Immediate push into in-memory `recentIssues` array for same-cycle duplicate detection. If Bucket B (`duplicate`, `needs-info`, `out-of-scope`, `non-bug`), post label + marker-checked comment and skip to `REPORTED`. If Bucket A (`bug`), enqueue for Stage 2. |
| `SANDBOX_RUNNING` | `reproducer.js` | `activeJob` written atomically with `step`: `CLONING_SANDBOX` -> `INSTALLING_DEPS` -> `GENERATING_TEST` -> `RUNNING_TEST`. |
| `VERIFIED` | `reproducer.js` | `repro_issue.js` exited. False-positive check passed (error originates in repo code, not `SyntaxError`/`MODULE_NOT_FOUND` in `repro_issue.js`; 1 self-correction retry allowed). Verdict saved, sandbox deleted, `activeJob = null`. |
| `REPORTED` | `reporter.js` | Included in `MORNING_REPORT.md` and the single GitHub briefing issue (`reportIssueNumber` saved to prevent duplicate issues). |

## 2. Crash-Recovery Resume Logic (`index.js` + `utils/state.js`)
Executed on every startup before Cycle #1:
1. **Load state:** Read `checkpoint.json`. If missing, initialize default empty schema atomically.
2. **Sweep orphans:** Scan `os.tmpdir()` for directories matching `/^sandbox-/`. Delete each via `fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 })` inside `try/catch` (log warning on `EBUSY` and continue).
3. **Inspect `activeJob`:**
   - If `activeJob === null`: log `[BOOT] Clean start.` and proceed to polling loop.
   - If `activeJob !== null`:
     1. Log `[CRASH_RECOVERY] Resuming Issue #<n> from interrupted step <step>.`
     2. Append record to `checkpoint.crashRecoveries`.
     3. Reset `activeJob.step = "CLONING_SANDBOX"` and `activeJob.sandboxPath = null` (never resume at `RUNNING_TEST` after sweeping the folder).
     4. Save `checkpoint.json` atomically.
     5. Run `reproducer.js` for `activeJob.issueNumber` immediately before resuming the 15-minute poll loop.

## 3. Guaranteed Sandbox Cleanup & Windows Process Control
1. **Fresh Clone:** Create `path.join(os.tmpdir(), 'sandbox-' + issueNumber + '-' + Date.now())`. Run `git clone --depth 1 <repoUrl> .` (timeout: 60s) and `npm.cmd install --no-audit --no-fund` (timeout: 120s).
2. **Generated Test Guardrail:** Prompt LLM to wrap `fetch()` in `try { ... } finally { server.close(); }` inside `repro_issue.js` so failed requests never hang the HTTP server.
3. **Execution Timeout & Tree Kill:** Run `node repro_issue.js` with `timeout: 30000` and scrubbed `env`. On timeout or abort on Windows, execute `execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'])` before cleanup so child processes release file locks.
4. **`finally` Cleanup:** Always execute `fs.rmSync(sandboxPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 })` inside a `finally` block wrapped in `try/catch`, then set `activeJob = null` atomically. Any locked remnant is caught by the next boot sweep.
