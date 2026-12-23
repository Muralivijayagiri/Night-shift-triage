import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Octokit } from '@octokit/rest';
import { log } from './utils/logger.js';
import { loadState, saveState, sweepOrphanSandboxes } from './utils/state.js';
import { createLlmClient, hasConfiguredProvider } from './utils/llm.js';
import { runWatcher } from './agents/watcher.js';
import { runReproducer } from './agents/reproducer.js';
import { runReporter } from './agents/reporter.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const POLL_INTERVAL_MS = 15 * 60 * 1000;
const MAX_ISSUES_PER_CYCLE = 5;
const MEMORY_PATH = path.join(ROOT_DIR, 'runs', 'omega-memory.json');
const REQUIRED_ENV_VARS = ['GITHUB_TOKEN', 'REPO_OWNER', 'REPO_NAME'];
const OMEGA_MEMORY_MODULE = '@future-agi/omega-memory';
const LLM_PROVIDER_ENV_KEYS = ['OPENROUTER_API_KEY', 'GROQ_API_KEY', 'XAI_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'];
const MEMORY_METHOD_NAMES = ['addMemory', 'save', 'store', 'remember', 'record', 'add'];

function loadConfig() {
  const missing = REQUIRED_ENV_VARS.filter((name) => {
    const value = process.env[name];
    return typeof value !== 'string' || value.trim().length === 0;
  });
  if (missing.length > 0) {
    log('ERROR', `Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
  if (!hasConfiguredProvider()) {
    log('ERROR', `Missing LLM provider key: set at least one of ${LLM_PROVIDER_ENV_KEYS.join(', ')}`);
    process.exit(1);
  }
  return {
    githubToken: process.env.GITHUB_TOKEN.trim(),
    repoOwner: process.env.REPO_OWNER.trim(),
    repoName: process.env.REPO_NAME.trim(),
  };
}

async function importOmegaModule(specifier) {
  try {
    return await import(specifier);
  } catch (error) {
    log('ERROR', `Failed to load ${specifier}: ${getErrorMessage(error)}`);
    return null;
  }
}

async function createOmegaClients() {
  const memoryModule = await importOmegaModule(OMEGA_MEMORY_MODULE);
  const llmClient = await createLlmClient();
  const memoryClient = createMemoryClient(memoryModule);
  const memoryStatus = memoryClient ? 'ready' : 'unavailable';
  log('BOOT', `Omega clients initialized (llm=auto, memory=${memoryStatus})`);
  return { llmClient, memoryClient };
}

function collectModuleMethods(moduleValue, methodNames) {
  const candidates = [moduleValue, moduleValue?.default, moduleValue?.Omega, moduleValue?.omega]
    .filter((candidate) => candidate && typeof candidate === 'object');
  const collected = {};
  for (const candidate of candidates) {
    for (const name of methodNames) {
      if (typeof candidate[name] === 'function' && typeof collected[name] !== 'function') {
        collected[name] = candidate[name].bind(candidate);
      }
    }
  }
  return Object.keys(collected).length > 0 ? collected : null;
}

function createMemoryClient(memoryModule) {
  if (!memoryModule) {
    return null;
  }
  try {
    const store = instantiateMemoryStore(memoryModule);
    if (store && typeof store.put === 'function') {
      return wrapMemoryStore(store);
    }
    const directMethods = collectModuleMethods(memoryModule, MEMORY_METHOD_NAMES);
    if (directMethods) {
      return directMethods;
    }
    log('ERROR', 'No compatible memory interface found in @future-agi/omega-memory');
    return null;
  } catch (error) {
    log('ERROR', `Failed to initialize Omega memory client: ${getErrorMessage(error)}`);
    return null;
  }
}

function instantiateMemoryStore(memoryModule) {
  const candidates = [memoryModule, memoryModule?.default, memoryModule?.stores]
    .filter((candidate) => candidate && typeof candidate === 'object');
  let inMemoryCtor = null;
  for (const candidate of candidates) {
    if (typeof candidate.FileMemoryStore === 'function') {
      fs.mkdirSync(path.dirname(MEMORY_PATH), { recursive: true });
      return new candidate.FileMemoryStore(MEMORY_PATH);
    }
    if (!inMemoryCtor && typeof candidate.InMemoryMemoryStore === 'function') {
      inMemoryCtor = candidate.InMemoryMemoryStore;
    }
  }
  if (inMemoryCtor) {
    return new inMemoryCtor();
  }
  const memoryStoreCtor = candidates.map((candidate) => candidate.MemoryStore).find((ctor) => typeof ctor === 'function');
  if (memoryStoreCtor) {
    return new memoryStoreCtor();
  }
  return null;
}

function wrapMemoryStore(store) {
  const save = (payload) => store.put(buildMemoryRecord(payload));
  return { save, add: save };
}

function buildMemoryRecord(payload) {
  const issueNumber = payload?.issueNumber;
  const metadata = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? { ...payload }
    : { value: payload ?? null };
  return {
    scope: 'org',
    orgId: 'night-shift',
    content: JSON.stringify(payload ?? {}),
    tags: ['night-shift', `issue-${issueNumber ?? 'unknown'}`],
    importance: 0.5,
    metadata,
  };
}

async function main() {
  const config = loadConfig();
  const octokit = new Octokit({ auth: config.githubToken });
  const { llmClient, memoryClient } = await createOmegaClients();
  const state = loadState(`${config.repoOwner}/${config.repoName}`);
  const context = { config, octokit, state, llmClient, memoryClient };

  let intervalId = null;
  registerShutdownHandlers(() => intervalId);

  await bootRecovery(context);
  await runCycle(context);

  intervalId = setInterval(() => {
    runCycle(context).catch((error) => log('ERROR', `Cycle invocation failed: ${getErrorMessage(error)}`));
  }, POLL_INTERVAL_MS);
  log('BOOT', 'Polling loop started (every 15 minutes).');
}

async function bootRecovery({ config, octokit, state, llmClient, memoryClient }) {
  sweepOrphanSandboxes();
  if (!state.activeJob) {
    log('BOOT', 'Clean start.');
    return;
  }

  const issueNumber = state.activeJob.issueNumber;
  const interruptedStep = state.activeJob.step;
  log('CRASH_RECOVERY', `Resuming Issue #${issueNumber} from interrupted step ${interruptedStep}.`);

  state.crashRecoveries = Array.isArray(state.crashRecoveries) ? state.crashRecoveries : [];
  state.crashRecoveries.push({
    issueNumber,
    interruptedStep,
    recoveredAt: new Date().toISOString(),
    action: 'DELETED_ORPHAN_SANDBOX_RESTARTED_FROM_CLONING_SANDBOX',
  });
  state.activeJob.step = 'CLONING_SANDBOX';
  state.activeJob.sandboxPath = null;
  saveState(state);

  const bug = await loadRecoveryBug({ config, octokit, state, issueNumber });
  try {
    await runReproducer({ bug, state, llmClient, memoryClient });
  } catch (error) {
    log('ERROR', `Crash recovery reproducer failed for Issue #${issueNumber}: ${getErrorMessage(error)}`);
  }
}

async function loadRecoveryBug({ config, octokit, state, issueNumber }) {
  const saved = state.issues?.[String(issueNumber)] ?? {};
  const githubIssue = await fetchIssueSafely(octokit, config, issueNumber);
  return {
    issueNumber,
    title: githubIssue?.title ?? saved.title ?? `Issue #${issueNumber}`,
    body: githubIssue?.body ?? '',
    repoUrl: `https://github.com/${config.repoOwner}/${config.repoName}.git`,
    category: saved.category ?? 'bug',
    confidence: saved.confidence ?? 0,
    reasoning: 'Crash recovery resume',
  };
}

async function fetchIssueSafely(octokit, config, issueNumber) {
  try {
    const response = await octokit.rest.issues.get({
      owner: config.repoOwner,
      repo: config.repoName,
      issue_number: issueNumber,
    });
    return response?.data ?? response ?? null;
  } catch (error) {
    const message = `Failed to fetch Issue #${issueNumber} from GitHub; using saved state: ${getErrorMessage(error)}`;
    if (isRateLimitError(error)) {
      log('RATE_LIMIT', message);
    } else {
      log('ERROR', message);
    }
    return null;
  }
}

async function runCycle({ config, octokit, state, llmClient, memoryClient }) {
  const cycleNumber = Number(state.cyclesCompleted ?? 0) + 1;
  log('POLL_START', `Cycle #${cycleNumber}`);
  try {
    const queuedBugs = await runWatcher({
      octokit,
      owner: config.repoOwner,
      repo: config.repoName,
      state,
      llmClient,
      memoryClient,
      maxIssues: MAX_ISSUES_PER_CYCLE,
    });

    for (const bug of queuedBugs) {
      await runReproducer({ bug, state, llmClient, memoryClient });
    }

    await runReporter({
      octokit,
      owner: config.repoOwner,
      repo: config.repoName,
      state,
      llmClient,
    });

    state.cyclesCompleted = cycleNumber;
    state.lastPolledAt = new Date().toISOString();
    saveState(state);
  } catch (error) {
    log('ERROR', `Cycle #${cycleNumber} failed: ${getErrorMessage(error)}`);
  }
}

function registerShutdownHandlers(getIntervalId) {
  const shutdown = () => {
    log('BOOT', 'Shutting down');
    const intervalId = getIntervalId();
    if (intervalId !== null) {
      clearInterval(intervalId);
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function isRateLimitError(error) {
  const status = error?.status ?? error?.response?.status;
  return status === 403 || status === 429;
}

function getErrorMessage(error) {
  return error?.message ?? String(error);
}

try {
  await main();
} catch (error) {
  log('ERROR', `Fatal startup error: ${getErrorMessage(error)}`);
  process.exit(1);
}
