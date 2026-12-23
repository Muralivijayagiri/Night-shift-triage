import { log } from '../utils/logger.js';
import { saveState } from '../utils/state.js';
import { resolveLlmClient } from '../utils/llm.js';

const BOT_MARKER = '<!-- omega-triage-bot -->';
const VALID_CATEGORIES = new Set(['bug', 'duplicate', 'needs-info', 'out-of-scope', 'non-bug']);
const LLM_METHODS = ['generateJSON', 'completeJSON', 'generateStructured', 'generateObject', 'complete', 'generate'];
const MEMORY_METHODS = ['addMemory', 'save', 'store', 'remember', 'record', 'add'];
const MAX_RATE_LIMIT_ATTEMPTS = 3;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1000;
const TRIAGE_SCHEMA = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: [...VALID_CATEGORIES] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    duplicateOf: { type: ['integer', 'null'] },
    reasoning: { type: 'string' },
  },
  required: ['category', 'confidence', 'duplicateOf', 'reasoning'],
  additionalProperties: false,
};

export async function runWatcher({ octokit, owner, repo, state, llmClient, memoryClient, maxIssues = 5 }) {
  state.issues ??= {};
  const activeLlm = await resolveLlmClient(llmClient);

  let openIssues;
  try {
    openIssues = await fetchOpenIssues(octokit, owner, repo);
  } catch (error) {
    if (isRateLimitError(error)) {
      log('RATE_LIMIT', `GitHub rate limit persisted while fetching issues: ${getErrorMessage(error)}`);
      return [];
    }
    throw error;
  }

  const repoIssues = buildRepoIssueIndex(openIssues, state);
  const eligibleIssues = selectEligibleIssues(openIssues, state);
  const limit = Number.isFinite(maxIssues) ? Math.max(0, Math.floor(maxIssues)) : 5;
  const recentIssues = [];
  const queuedBugs = [];

  for (const issue of eligibleIssues.slice(0, limit)) {
    try {
      const queued = await processIssue({
        octokit,
        owner,
        repo,
        issue,
        state,
        llmClient: activeLlm,
        memoryClient,
        repoIssues,
        recentIssues,
      });
      if (queued) {
        queuedBugs.push(queued);
      }
    } catch (error) {
      if (isRateLimitError(error)) {
        log('RATE_LIMIT', `Stopping triage run after rate limit on issue #${issue.number}: ${getErrorMessage(error)}`);
        break;
      }
      log('ERROR', `Failed to triage issue #${issue.number}: ${getErrorMessage(error)}`);
    }
  }

  return queuedBugs;
}

async function processIssue({ octokit, owner, repo, issue, state, llmClient, memoryClient, repoIssues, recentIssues }) {
  const triage = await classifyIssue({ issue, llmClient, repoIssues, recentIssues });
  const duplicateOf = resolveDuplicateOf(
    triage.category,
    triage.duplicateOf,
    issue,
    repoIssues,
    recentIssues,
  );
  const summary = {
    issueNumber: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    category: triage.category,
    confidence: triage.confidence,
    duplicateOf,
    reasoning: triage.reasoning,
  };

  recentIssues.push(summary);
  await saveMemory(memoryClient, summary);

  let commentCount = Number(issue.comments ?? 0);
  if (triage.category !== 'bug') {
    commentCount = await applyBucketBActions({
      octokit,
      owner,
      repo,
      issue,
      category: triage.category,
      duplicateOf,
    });
  }

  state.issues[String(issue.number)] = {
    issueNumber: issue.number,
    title: issue.title,
    state: triage.category === 'bug' ? 'TRIAGED' : 'REPORTED',
    category: triage.category,
    confidence: triage.confidence,
    duplicateOf,
    commentCount,
    updatedAt: new Date().toISOString(),
  };
  saveState(state);
  log('TRIAGE', `Issue #${issue.number} classified as ${triage.category} (confidence ${triage.confidence})`);

  if (triage.category !== 'bug') {
    return null;
  }

  return {
    issueNumber: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    repoUrl: `https://github.com/${owner}/${repo}.git`,
    category: triage.category,
    confidence: triage.confidence,
    reasoning: triage.reasoning,
  };
}

async function classifyIssue({ issue, llmClient, repoIssues, recentIssues }) {
  const prompt = buildTriagePrompt({ issue, repoIssues, recentIssues });
  const raw = await callLLM(llmClient, prompt);
  const parsed = parseTriageResult(raw);
  return {
    category: normalizeCategory(parsed.category),
    confidence: normalizeConfidence(parsed.confidence),
    duplicateOf: normalizeDuplicateOf(parsed.duplicateOf),
    reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning : '',
  };
}

function buildTriagePrompt({ issue, repoIssues, recentIssues }) {
  const repoCandidates = repoIssues.filter((candidate) => getIssueNumber(candidate) !== issue.number);
  const recentCandidates = recentIssues.filter((candidate) => getIssueNumber(candidate) !== issue.number);
  return [
    'You triage GitHub issues for a Node.js/API bug reproduction crew.',
    'Choose exactly one category: "bug" (runtime/logic bug or API/route bug), "duplicate", "needs-info", "out-of-scope", or "non-bug".',
    'Use "duplicate" ONLY when a DIFFERENT previously processed issue (from state or triaged earlier in this cycle) has the exact same root cause; set duplicateOf to that other issue number. Unprocessed open issues are not candidates. Never mark an issue as a duplicate of itself.',
    '',
    `Issue #${issue.number}: ${issue.title}`,
    `Body: ${issue.body ?? '(empty)'}`,
    `Labels: ${formatLabels(issue.labels)}`,
    '',
    'Previously processed repository issues (for duplicate detection, current issue excluded):',
    formatCandidateIssues(repoCandidates),
    '',
    'Issues triaged earlier in this cycle (for duplicate detection, current issue excluded):',
    formatCandidateIssues(recentCandidates),
    '',
    'Respond with strict JSON only: {"category":"...","confidence":0.0,"duplicateOf":null,"reasoning":"..."}.',
  ].join('\n');
}

function formatLabels(labels) {
  if (!Array.isArray(labels) || labels.length === 0) {
    return '(none)';
  }
  return labels
    .map((label) => (typeof label === 'string' ? label : label?.name))
    .filter(Boolean)
    .join(', ');
}

function formatCandidateIssues(issues) {
  if (issues.length === 0) {
    return '(none)';
  }
  return issues
    .map((item) => {
      const number = item.issueNumber ?? item.number;
      const category = item.category ? ` [${item.category}]` : '';
      const body = makeExcerpt(item.body);
      return `#${number} ${item.title}${category}${body ? `: ${body}` : ''}`;
    })
    .join('\n');
}

function makeExcerpt(text, maxLength = 300) {
  if (typeof text !== 'string') {
    return '';
  }
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}...` : normalized;
}

async function callLLM(llmClient, prompt) {
  if (!llmClient) {
    throw new Error('llmClient is required');
  }

  const request = {
    prompt,
    messages: [{ role: 'user', content: prompt }],
    schema: TRIAGE_SCHEMA,
    responseFormat: 'json',
  };

  if (typeof llmClient === 'function') {
    return llmClient(request);
  }

  for (const methodName of LLM_METHODS) {
    if (typeof llmClient[methodName] === 'function') {
      return llmClient[methodName](request);
    }
  }

  if (typeof llmClient.chat?.completions?.create === 'function') {
    return llmClient.chat.completions.create({
      messages: [{ role: 'user', content: prompt }],
      response_format: { type: 'json_object' },
    });
  }

  throw new Error('llmClient does not expose a supported LLM method');
}

function parseTriageResult(raw) {
  if (raw && typeof raw === 'object') {
    if (typeof raw.category === 'string') {
      return raw;
    }
    if (raw.data && typeof raw.data === 'object') {
      return parseTriageResult(raw.data);
    }
    if (raw.result && typeof raw.result === 'object') {
      return parseTriageResult(raw.result);
    }
    if (raw.output && typeof raw.output === 'object') {
      return parseTriageResult(raw.output);
    }
    if (raw.content) {
      return parseTriageResult(raw.content);
    }
    if (raw.choices) {
      const content = raw.choices[0]?.message?.content;
      if (content) {
        return parseTriageResult(content);
      }
    }
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const json = trimmed.startsWith('```')
      ? trimmed.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
      : trimmed;
    return JSON.parse(json);
  }

  throw new Error('LLM returned an invalid triage response');
}

function normalizeCategory(value) {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (VALID_CATEGORIES.has(normalized)) {
    return normalized;
  }
  if (normalized.includes('bug') && !normalized.startsWith('non')) {
    return 'bug';
  }
  return 'needs-info';
}

function normalizeConfidence(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  return Math.min(1, Math.max(0, numeric));
}

function normalizeDuplicateOf(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isInteger(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const match = value.match(/\d+/);
    return match ? Number(match[0]) : null;
  }
  if (typeof value === 'object' && Number.isInteger(value.number)) {
    return value.number;
  }
  return null;
}

function getIssueNumber(item) {
  if (Number.isInteger(item?.issueNumber)) {
    return item.issueNumber;
  }
  if (Number.isInteger(item?.number)) {
    return item.number;
  }
  return null;
}

function resolveDuplicateOf(category, duplicateOf, issue, repoIssues, recentIssues) {
  if (category !== 'duplicate') {
    return null;
  }
  if (duplicateOf !== null && duplicateOf !== issue.number) {
    return duplicateOf;
  }

  const targetTitle = normalizeTitle(issue.title);
  if (!targetTitle) {
    return null;
  }
  const match = [...repoIssues, ...recentIssues].find((candidate) => {
    const number = getIssueNumber(candidate);
    return number !== null && number !== issue.number && normalizeTitle(candidate.title) === targetTitle;
  });
  const matchNumber = getIssueNumber(match);
  return matchNumber !== issue.number ? matchNumber : null;
}

function normalizeTitle(title) {
  return typeof title === 'string' ? title.trim().toLowerCase().replace(/\s+/g, ' ') : '';
}

async function applyBucketBActions({ octokit, owner, repo, issue, category, duplicateOf }) {
  await requestWithRateLimit(`add label to #${issue.number}`, () =>
    octokit.rest.issues.addLabels({
      owner,
      repo,
      issue_number: issue.number,
      labels: [category],
    }),
  );

  const comments = await fetchComments(octokit, owner, repo, issue.number);
  const hasBotComment = comments.some(
    (comment) => typeof comment.body === 'string' && comment.body.includes(BOT_MARKER),
  );
  if (hasBotComment) {
    return comments.length;
  }

  await requestWithRateLimit(`post comment on #${issue.number}`, () =>
    octokit.rest.issues.createComment({
      owner,
      repo,
      issue_number: issue.number,
      body: buildComment(category, duplicateOf),
    }),
  );
  return comments.length + 1;
}

function buildComment(category, duplicateOf) {
  const lines = [BOT_MARKER];
  if (category === 'duplicate') {
    lines.push(
      duplicateOf
        ? `Duplicate of #${duplicateOf}.`
        : 'This issue appears to be a duplicate of an existing issue.',
    );
  } else if (category === 'needs-info') {
    lines.push('This issue is missing information needed to reproduce it. Please provide reproducible inputs, full error logs, endpoint paths, or function names.');
  } else if (category === 'out-of-scope') {
    lines.push('This issue is outside the scope of this automated triage crew, which only covers pure Node.js/API bugs and cannot run browser/UI, mobile, Docker, database, or third-party credential workflows.');
  } else {
    lines.push('This issue is not a reproducible bug (feature request, documentation change, question, or spam), so it will not be routed to sandbox verification.');
  }
  return lines.join('\n');
}

async function saveMemory(memoryClient, summary) {
  if (!memoryClient) {
    return;
  }

  let method;
  if (typeof memoryClient === 'function') {
    method = memoryClient;
  } else {
    const methodName = MEMORY_METHODS.find((name) => typeof memoryClient[name] === 'function');
    if (!methodName) {
      return;
    }
    method = memoryClient[methodName].bind(memoryClient);
  }

  try {
    await method(summary);
  } catch (error) {
    log('ERROR', `Failed to save issue #${summary.issueNumber} to memory: ${getErrorMessage(error)}`);
  }
}

function buildRepoIssueIndex(openIssues, state) {
  const openByNumber = new Map();
  for (const item of openIssues) {
    if (item.pull_request || hasLabel(item, 'night-shift-report')) {
      continue;
    }
    openByNumber.set(item.number, item);
  }

  const issues = new Map();
  for (const [numberKey, entry] of Object.entries(state.issues ?? {})) {
    const number = Number(numberKey);
    if (!Number.isInteger(number)) {
      continue;
    }
    const openItem = openByNumber.get(number);
    const title = entry?.title ?? openItem?.title;
    if (!title) {
      continue;
    }
    issues.set(number, {
      number,
      title,
      body: openItem?.body ?? '',
      category: entry?.category,
    });
  }
  return [...issues.values()];
}

function selectEligibleIssues(openIssues, state) {
  return openIssues.filter((issue) => {
    if (issue.pull_request || hasLabel(issue, 'night-shift-report')) {
      return false;
    }
    const saved = state.issues?.[String(issue.number)];
    if (!saved) {
      return true;
    }
    if (saved.category !== 'needs-info') {
      return false;
    }
    const currentCount = Number(issue.comments ?? 0);
    const savedCount = Number(saved.commentCount ?? 0);
    return currentCount > savedCount;
  });
}

function hasLabel(issue, name) {
  const labels = Array.isArray(issue.labels) ? issue.labels : [];
  return labels.some((label) => {
    const labelName = typeof label === 'string' ? label : label?.name;
    return typeof labelName === 'string' && labelName.toLowerCase() === name.toLowerCase();
  });
}

async function fetchOpenIssues(octokit, owner, repo) {
  const issues = [];
  let page = 1;
  while (true) {
    const response = await requestWithRateLimit(`list issues (page ${page})`, () =>
      octokit.rest.issues.listForRepo({ owner, repo, state: 'open', per_page: 100, page }),
    );
    const items = extractData(response);
    issues.push(...items);
    if (items.length < 100) {
      break;
    }
    page += 1;
  }
  return issues;
}

async function fetchComments(octokit, owner, repo, issueNumber) {
  const comments = [];
  let page = 1;
  while (true) {
    const response = await requestWithRateLimit(`list comments for #${issueNumber}`, () =>
      octokit.rest.issues.listComments({
        owner,
        repo,
        issue_number: issueNumber,
        per_page: 100,
        page,
      }),
    );
    const items = extractData(response);
    comments.push(...items);
    if (items.length < 100) {
      break;
    }
    page += 1;
  }
  return comments;
}

function extractData(response) {
  if (Array.isArray(response)) {
    return response;
  }
  return Array.isArray(response?.data) ? response.data : [];
}

async function requestWithRateLimit(label, action) {
  let attempt = 1;
  while (true) {
    try {
      return await action();
    } catch (error) {
      if (!isRateLimitError(error) || attempt >= MAX_RATE_LIMIT_ATTEMPTS) {
        throw error;
      }
      const waitMs = getRateLimitWaitMs(error);
      log('RATE_LIMIT', `${label} hit GitHub rate limit (${getStatus(error)}); waiting ${waitMs}ms before retry ${attempt}`);
      await sleep(waitMs);
      attempt += 1;
    }
  }
}

function isRateLimitError(error) {
  const status = getStatus(error);
  return status === 403 || status === 429;
}

function getStatus(error) {
  return error?.status ?? error?.response?.status;
}

function getRateLimitWaitMs(error) {
  const retryAfter = getHeader(error, 'retry-after');
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }
  }

  const reset = Number(getHeader(error, 'x-ratelimit-reset'));
  if (Number.isFinite(reset) && reset > 0) {
    return Math.max(0, reset * 1000 - Date.now());
  }
  return DEFAULT_RATE_LIMIT_WAIT_MS;
}

function getHeader(error, name) {
  const headers = error?.headers ?? error?.response?.headers ?? {};
  const key = Object.keys(headers).find((header) => header.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

function getErrorMessage(error) {
  return error?.message ?? String(error);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
