# SONAR_AND_SAFETY.md

## 1. SonarQube Cloud Quality Gate Rules (`main`)
- **Zero Hardcoded Secrets:** Load `GITHUB_TOKEN`, `REPO_OWNER`, `REPO_NAME`, and LLM API keys strictly from `process.env` via `.env` (gitignored). Commit `.env.example` with blank placeholder values.
- **Low Cognitive Complexity:** Keep functions under ~15 cognitive complexity. Split `watcher.js`, `reproducer.js`, and `reporter.js` into small single-purpose helpers (e.g., `classifyIssue`, `postIdempotentComment`, `runCommandWithTimeout`, `cleanupSandbox`).
- **Zero Code Smells:**
  - No unused variables, unreachable code, or dead imports.
  - No empty `catch` blocks—always log error context via `utils/logger.js`.
  - Avoid deeply nested callbacks/conditionals; use early returns and `async/await`.
  - Handle every Promise rejection cleanly (no floating promises).

## 2. Safe `child_process` Execution
- **Ban string-interpolated `exec`:** Use `child_process.execFile` (or `spawn`) with strict argument arrays (`['clone', '--depth', '1', repoUrl, '.']`) to prevent command injection hotspots.
- **Windows Compatibility:** Resolve npm executable explicitly: `const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm';`.
- **Scrubbed Environment:** Pass a minimal `env` object to `node repro_issue.js` (e.g., `{ PATH: process.env.PATH, NODE_ENV: 'test', TEMP: process.env.TEMP, TMP: process.env.TMP }`). Explicitly omit `GITHUB_TOKEN` and all LLM API keys.
- **Strict Timeouts:** `git clone` (60s), `npm install` (120s), `node repro_issue.js` (30s) with Windows `taskkill /pid <pid> /T /F` fallback.

## 3. GitHub API Idempotency & Rate-Limit Handling
- **Scoped Token:** Fine-Grained PAT with `Issues: Read/Write` and `Contents: Read-only`.
- **Duplicate-Comment Guard:** Before calling `octokit.rest.issues.createComment`, fetch existing comments and skip posting if any comment body contains `<!-- omega-triage-bot -->`.
- **Rate-Limit Backoff:** Inspect `x-ratelimit-remaining` and `retry-after` headers on `403`/`429` responses. Pause cleanly until `x-ratelimit-reset` instead of crashing the loop.
- **Single Report Issue:** Only call `octokit.rest.issues.create` for the morning briefing if `checkpoint.reportIssueNumber === null`; save the returned issue number atomically immediately after creation.

## 4. Heartbeat Logging & Atomic Persistence
- **Heartbeat Log (`runs/night-shift.log`):** Append ISO-8601 UTC lines for every `[BOOT]`, `[POLL_START]`, `[TRIAGE]`, `[SANDBOX]`, `[VERDICT]`, `[CRASH_RECOVERY]`, `[RATE_LIMIT]`, `[ERROR]`, and `[REPORT]` event.
- **Atomic Writes (`utils/state.js`):** Always write `checkpoint.json.tmp`, flush, then call `fs.renameSync('checkpoint.json.tmp', 'checkpoint.json')` so `taskkill /F` never produces a truncated JSON file.
