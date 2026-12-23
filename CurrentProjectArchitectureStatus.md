- **Done (Tasks 1–6 + Final Verification):** Configs, `utils/logger.js`, `utils/state.js`, `utils/llm.js` (provider auto-select; falls back on 401/402/403/429), agents, `index.js`; deps installed; missing-env boot exits 1 with `[ERROR]`.
- **Runtime note:** Omega memory uses `InMemoryMemoryStore` (no `runs/omega-memory.json` lock file on Windows); disk persistence remains `checkpoint.json`. LLM provider order is Groq-first, then OpenRouter/XAI/Gemini/OpenAI to avoid spending a failing call on OpenRouter 402 credits. Watcher duplicate context uses only previously processed `state.issues` + `recentIssues` (unprocessed open issues excluded), preventing mutual-duplicate misclassification. Reproducer includes the cloned repo file list (excluding `node_modules`/`.git`), `package.json`, and up to 3 relevant JS source snippets (max 6 KB each, main entry/src/issue keywords) in its generation/retry prompts; LLM client retries the same provider once on HTTP 400 `json_validate_failed`. SonarQube fixes in `agents/reproducer.js`: sandboxes use `fs.mkdtempSync` with `sandbox-*` prefix and `0700` permissions, `files.sort` has an explicit comparator, stack-location regexes were replaced with linear string parsing, and the timeout cleanup promise is explicitly `void`ed.
```text
Nigh_Shift/
├── index.js
├── agents/ (watcher.js, reproducer.js, reporter.js)
├── utils/ (logger.js, state.js, llm.js)
├── runs/
├── Project_context/ (ARCHITECTURE.md, FINAL_PRD.md, SONAR_AND_SAFETY.md, WORKFLOWS.md)
├── .env.example
├── .gitignore
├── package.json
└── CurrentProjectArchitectureStatus.md
```
- **Next for you:** Update `.env` (copy from `.env.example`): keep `GITHUB_TOKEN`/`REPO_OWNER`/`REPO_NAME`, replace `LLM_API_KEY` with at least one of `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `XAI_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY`, then run `npm.cmd start`.
