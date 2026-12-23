# Night Shift Triage

<div align="center">

**An automated GitHub issue triage and sandbox verification crew.**

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![GitHub API](https://img.shields.io/badge/GitHub-REST_API-181717?logo=github&logoColor=white)](https://docs.github.com/en/rest)
[![Omega](https://img.shields.io/badge/Omega-Future%20AGI-6C47FF)](https://github.com/Future-AGI)

</div>

---

Night Shift Triage polls a GitHub repository for open issues, classifies them with an LLM, reproduces confirmed bug reports inside disposable sandboxes, and delivers a daily morning report. It is designed to run unattended for long shifts with persistent state and crash recovery.

## How It Works

```text
                ┌──────────────────────────────────────────────┐
                │              index.js (Orchestrator)         │
                │  Boot recovery → poll every 15 minutes       │
                └───────────────┬──────────────────────────────┘
                                │
        ┌───────────────────────┼────────────────────────┐
        ▼                       ▼                        ▼
┌─────────────────┐   ┌──────────────────┐   ┌──────────────────────┐
│   Watcher       │   │   Reproducer     │   │      Reporter        │
│  Triage issues  │──▶│  Verify bugs in  │──▶│  Write morning       │
│  & detect dups  │   │  temp sandboxes  │   │  report + briefing   │
└─────────────────┘   └──────────────────┘   └──────────────────────┘
```

1. **Watcher** — Fetches open issues (excluding pull requests and briefing issues), classifies each into a triage category, checks for duplicates against previously processed issues, and labels/comments on non-bug reports.
2. **Reproducer** — For each issue classified as a `bug`, clones the target repository into a fresh temporary sandbox, installs dependencies, generates a self-contained `repro_issue.js` using the repository's actual files and source snippets as context, and executes it to confirm or rule out the bug.
3. **Reporter** — Produces `MORNING_REPORT.md` and creates or updates a single GitHub briefing issue in the target repository.

## Triage Categories

| Category | Routed to sandbox | Action |
| --- | :---: | --- |
| `bug` | Yes | Queued for sandbox reproduction and verification |
| `duplicate` | No | Labeled `duplicate`; comment references the original issue when known |
| `needs-info` | No | Labeled `needs-info`; re-evaluated when a new human comment arrives |
| `out-of-scope` | No | Labeled `out-of-scope`; comment explains Node.js/API-only scope |
| `non-bug` | No | Labeled `non-bug`; feature requests, docs, questions, and spam are parked |

## Features

- **LLM-powered triage** with strict JSON schema responses and provider fallback.
- **Automatic duplicate detection** scoped to previously processed issues and issues already triaged in the current cycle, so groups of similar unprocessed issues are not all discarded as duplicates.
- **Real sandbox verification** in a fresh temp clone per issue, with timeouts, generated reproduction scripts, and one self-correction retry.
- **Repository-aware reproduction** using the actual file list, `package.json`, and relevant source excerpts to target the exact route or API behavior.
- **Persistent state** in `checkpoint.json` with atomic writes and crash recovery for interrupted jobs.
- **Idempotent GitHub updates** using a comment marker so bot comments are never posted twice.
- **Windows-friendly process cleanup** including process-tree termination and orphan sandbox sweeping on boot.
- **Daily report** written to `MORNING_REPORT.md` and mirrored to a single GitHub briefing issue.

## Project Structure

```text
night-shift-triage/
├── index.js                  # Orchestrator, 15-minute poll loop, crash recovery
├── agents/
│   ├── watcher.js            # Issue fetch, classification, dedup, labeling
│   ├── reproducer.js         # Sandbox clone, repro generation, verification
│   └── reporter.js           # MORNING_REPORT.md and GitHub briefing issue
├── utils/
│   ├── state.js              # Atomic checkpoint.json persistence + sandbox sweep
│   ├── llm.js                # Provider order, fallback, JSON validation retry
│   └── logger.js             # Timestamped logging to runs/night-shift.log
├── Project_context/          # Product, architecture, and workflow docs
├── runs/                     # Runtime logs (generated, gitignored)
├── checkpoint.json           # Persistent state (generated, gitignored)
├── MORNING_REPORT.md         # Latest report (generated, gitignored)
├── .env.example
├── package.json
└── README.md
```

## Getting Started

### Prerequisites

- Node.js **20 or newer**
- Git
- npm
- A GitHub personal access token with access to the target repository's issues

### Installation

```bash
git clone https://github.com/Muralivijayagiri/Night-shift-triage.git
cd Night-shift-triage
npm install
```

### Configuration

Copy the example environment file and fill in the values:

```bash
cp .env.example .env
```

| Variable | Required | Description |
| --- | :---: | --- |
| `GITHUB_TOKEN` | Yes | GitHub token used to read issues, apply labels, and post comments |
| `REPO_OWNER` | Yes | Owner or organization of the target repository |
| `REPO_NAME` | Yes | Name of the target repository |
| `GROQ_API_KEY` | One LLM key required | Groq API key (tried first) |
| `GROQ_MODEL` | No | Override the default Groq model (`openai/gpt-oss-120b`) |
| `OPENROUTER_API_KEY` | One LLM key required | OpenRouter API key (fallback provider) |
| `OPENROUTER_MODEL` | No | Override the default OpenRouter model (`openai/gpt-4o-mini`) |
| `XAI_API_KEY` | One LLM key required | xAI API key |
| `XAI_MODEL` | No | Override the default xAI model (`grok-4`) |
| `GEMINI_API_KEY` | One LLM key required | Google Gemini API key |
| `GEMINI_MODEL` | No | Override the default Gemini model (`gemini-3.5-flash`) |
| `OPENAI_API_KEY` | One LLM key required | OpenAI API key |
| `OPENAI_MODEL` | No | Override the default OpenAI model (`gpt-4o-mini`) |

At least one LLM provider key is required. Providers are tried in this order: **Groq → OpenRouter → xAI → Gemini → OpenAI**. Providers that fail with HTTP `401`, `402`, `403`, or `429` fall back to the next configured provider. HTTP `400` `json_validate_failed` responses are retried once on the same provider.

### Run

```bash
npm start
```

The first cycle starts immediately, then runs every 15 minutes. Each cycle processes up to 5 eligible issues.

## Outputs

| Output | Location | Description |
| --- | --- | --- |
| State | `checkpoint.json` | Processed issues, active job, cycle count, and crash recovery history |
| Log | `runs/night-shift.log` | Append-only timestamped activity log |
| Report | `MORNING_REPORT.md` | Latest shift summary and verification results |
| Briefing issue | Target GitHub repository | Single issue labeled `night-shift-report`, updated each cycle |

## Environment & Safety Notes

- Sandboxes are created under the OS temp directory as `sandbox-<issueNumber>-<timestamp>`.
- Timed-out commands are terminated with `taskkill /T /F` on Windows so file locks are released before cleanup.
- Orphaned `sandbox-*` directories are swept automatically on startup.
- Interrupted jobs recorded in `checkpoint.json` are restarted from the clone step after crash recovery.
- `checkpoint.json`, runtime logs, `.env`, and generated reports are gitignored.
- Issue reproduction never modifies repository source files and never opens pull requests.
