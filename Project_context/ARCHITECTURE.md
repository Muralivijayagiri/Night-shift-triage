# ARCHITECTURE.md

## 1. Exact Folder Structure
```text
night-shift-triage/
├── index.js                 # Orchestrator: boot recovery, 15-min poll loop, pipeline runner
├── agents/
│   ├── watcher.js           # Stage 1: GitHub fetch, 6-bucket LLM triage, in-cycle dedup, label/comment
│   ├── reproducer.js        # Stage 2: fresh temp clone, npm.cmd install, repro_issue.js gen & run
│   └── reporter.js          # Stage 3: MORNING_REPORT.md generation + single GitHub briefing issue
├── utils/
│   ├── state.js             # Atomic checkpoint.json I/O + os.tmpdir() sandbox-* sweep
│   └── logger.js            # Append-only timestamped heartbeat logger -> runs/night-shift.log
├── runs/
│   └── night-shift.log      # Generated at runtime (append-only)
├── checkpoint.json          # Generated at runtime (atomic tmp -> rename)
├── MORNING_REPORT.md        # Generated at end of each cycle and shift
├── .env.example             # Committed template (GITHUB_TOKEN, REPO_OWNER, REPO_NAME, LLM_API_KEY)
├── .env                     # Gitignored secrets
├── .gitignore
└── package.json
```

## 2. Exact `checkpoint.json` Schema
```json
{
  "version": "1.0.0",
  "targetRepo": "acme-corp/checkout-api",
  "startedAt": "2026-12-23T18:25:00.000Z",
  "lastPolledAt": "2026-12-23T18:40:00.000Z",
  "cyclesCompleted": 1,
  "reportIssueNumber": null,
  "activeJob": {
    "issueNumber": 41,
    "state": "SANDBOX_RUNNING",
    "step": "CLONING_SANDBOX",
    "sandboxPath": "C:\\Users\\Dev\\AppData\\Local\\Temp\\sandbox-41-1734912960",
    "startedAt": "2026-12-23T18:41:00.000Z",
    "retryCount": 0
  },
  "issues": {
    "41": {
      "issueNumber": 41,
      "title": "POST /api/cart/checkout crashes with 500 when couponCode is null",
      "state": "VERIFIED",
      "category": "bug",
      "confidence": 0.98,
      "duplicateOf": null,
      "commentCount": 0,
      "verdict": "CONFIRMED_BUG",
      "stackTrace": "TypeError: Cannot read properties of null (reading 'toUpperCase') at applyCoupon (src/routes/cart.js:48:29)",
      "reproSteps": "POST /api/cart/checkout with {\"userId\":\"u1\",\"couponCode\":null}",
      "location": "src/routes/cart.js:48:29",
      "updatedAt": "2026-12-23T18:42:15.000Z"
    }
  },
  "crashRecoveries": [
    {
      "issueNumber": 45,
      "interruptedStep": "RUNNING_TEST",
      "recoveredAt": "2026-12-23T21:01:00.000Z",
      "action": "DELETED_ORPHAN_SANDBOX_RESTARTED_FROM_CLONING_SANDBOX"
    }
  ]
}
```
*Note: When idle, `activeJob` is `null`.*

## 3. Inter-Agent Data Payloads

### `watcher.js` -> `reproducer.js` (Queued Bug Item)
```json
{
  "issueNumber": 41,
  "title": "POST /api/cart/checkout crashes with 500 when couponCode is null",
  "body": "Sending { userId: 'u1', couponCode: null } throws TypeError...",
  "repoUrl": "https://github.com/acme-corp/checkout-api.git",
  "category": "bug",
  "confidence": 0.96,
  "reasoning": "Pure Node.js/Express TypeError with explicit payload."
}
```

### `reproducer.js` -> `checkpoint.json` & `@future-agi/omega-memory`
```json
{
  "issueNumber": 41,
  "verdict": "CONFIRMED_BUG",
  "confidence": 0.98,
  "location": "src/routes/cart.js:48:29",
  "stackTrace": "REPRODUCED_500: TypeError: Cannot read properties of null (reading 'toUpperCase')...",
  "reproScript": "repro_issue.js",
  "exitCode": 1,
  "durationMs": 4820,
  "errorOrigin": "REPO_CODE"
}
```
*Valid `verdict` values: `"CONFIRMED_BUG"` | `"UNREPRODUCED"` | `"SANDBOX_ERROR"`.*

### `checkpoint.json` + `runs/night-shift.log` -> `reporter.js`
```json
{
  "shiftSummary": {
    "targetRepo": "acme-corp/checkout-api",
    "startedAt": "2026-12-23T18:25:00.000Z",
    "endedAt": "2026-12-24T00:30:00.000Z",
    "cyclesCompleted": 24,
    "scanned": 5,
    "confirmedBugs": 2,
    "parkedOrSkipped": 3,
    "crashRecoveriesCount": 1
  },
  "confirmedBugs": [],
  "triagedIssues": [],
  "crashRecoveries": []
}
```

## 4. `@future-agi/omega-*` & `tirion` Usage Boundaries
- **`@future-agi/omega-core`** (`index.js`): Orchestrates agent lifecycle, scheduling loop, and stage transitions (`watcher` -> `reproducer` -> `reporter`).
- **`@future-agi/omega-sdk`** (`watcher.js`, `reproducer.js`, `reporter.js`): Executes direct LLM calls with strict JSON schema output for triage classification, `repro_issue.js` code generation, and `MORNING_REPORT.md` synthesis.
- **`@future-agi/omega-memory`** (`reproducer.js`, `watcher.js`): Stores per-issue reproduction context, stack traces, and recent issue summaries for duplicate matching across cycles.
- **`tirion`**: Development-time coding agent only. Zero runtime imports or dependencies on `tirion` inside the Node.js application.
