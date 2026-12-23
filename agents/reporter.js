import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from '../utils/logger.js';
import { saveState } from '../utils/state.js';
import { resolveLlmClient } from '../utils/llm.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_PATH = path.join(ROOT_DIR, 'MORNING_REPORT.md');
const REPORT_LABEL = 'night-shift-report';
const LLM_METHODS = ['complete', 'generate', 'generateText', 'completeText', 'generateJSON', 'completeJSON', 'generateStructured', 'generateObject'];
const MAX_RATE_LIMIT_ATTEMPTS = 3;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1000;
const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    markdown: { type: 'string' },
  },
  required: ['markdown'],
  additionalProperties: false,
};

export async function runReporter({ octokit, owner, repo, state, llmClient }) {
  const endedAt = new Date().toISOString();
  const summary = buildSummaryPayload({ state, owner, repo, endedAt });
  const activeLlm = await resolveLlmClient(llmClient);

  log('REPORT', `Generating morning report for ${summary.shiftSummary.targetRepo} (scanned ${summary.shiftSummary.scanned})`);
  const markdown = await generateReportMarkdown({ llmClient: activeLlm, summary });
  writeReportFile(markdown);
  log('REPORT', 'Wrote MORNING_REPORT.md');

  let briefingUpdated = false;
  try {
    briefingUpdated = await upsertBriefingIssue({ octokit, owner, repo, state, markdown, endedAt });
  } catch (error) {
    if (isRateLimitError(error)) {
      log('RATE_LIMIT', `GitHub rate limit prevented briefing issue update: ${getErrorMessage(error)}`);
    }
    log('ERROR', `Failed to update GitHub briefing issue: ${getErrorMessage(error)}`);
  }

  if (briefingUpdated) {
    markIncludedIssuesReported(state, summary);
  }

  return {
    ...summary,
    markdown,
    reportIssueNumber: state.reportIssueNumber ?? null,
    briefingUpdated,
  };
}

function buildSummaryPayload({ state, owner, repo, endedAt }) {
  const issues = Object.entries(state.issues ?? {})
    .filter(([, entry]) => entry && typeof entry === 'object')
    .map(([key, entry]) => toSummaryIssue(key, entry))
    .sort((a, b) => Number(a.issueNumber) - Number(b.issueNumber));

  const confirmedBugs = issues.filter((issue) => issue.verdict === 'CONFIRMED_BUG');
  const triagedIssues = issues.filter((issue) => issue.verdict !== 'CONFIRMED_BUG');
  const crashRecoveries = Array.isArray(state.crashRecoveries) ? state.crashRecoveries : [];

  return {
    shiftSummary: {
      targetRepo: state.targetRepo ?? `${owner}/${repo}`,
      startedAt: state.startedAt ?? null,
      endedAt,
      cyclesCompleted: Number(state.cyclesCompleted ?? 0),
      scanned: issues.length,
      confirmedBugs: confirmedBugs.length,
      parkedOrSkipped: triagedIssues.length,
      crashRecoveriesCount: crashRecoveries.length,
    },
    confirmedBugs,
    triagedIssues,
    crashRecoveries,
  };
}

function toSummaryIssue(key, entry) {
  return {
    issueNumber: entry.issueNumber ?? Number(key),
    title: entry.title ?? '',
    state: entry.state ?? 'REPORTED',
    category: entry.category ?? 'unknown',
    confidence: entry.confidence ?? null,
    duplicateOf: entry.duplicateOf ?? null,
    commentCount: entry.commentCount ?? 0,
    verdict: entry.verdict ?? null,
    stackTrace: entry.stackTrace ?? null,
    reproSteps: entry.reproSteps ?? null,
    location: entry.location ?? null,
    updatedAt: entry.updatedAt ?? null,
  };
}

async function generateReportMarkdown({ llmClient, summary }) {
  if (!llmClient) {
    return buildFallbackMarkdown(summary);
  }

  try {
    const response = await callLLM(llmClient, buildReportPrompt(summary));
    const markdown = extractReportText(response);
    if (markdown) {
      return markdown;
    }
    log('ERROR', 'LLM returned an empty report; using deterministic Markdown fallback');
  } catch (error) {
    log('ERROR', `LLM report generation failed; using deterministic Markdown fallback: ${getErrorMessage(error)}`);
  }
  return buildFallbackMarkdown(summary);
}

function buildReportPrompt(summary) {
  const reportDate = summary.shiftSummary.endedAt.slice(0, 10);
  return [
    'You are writing MORNING_REPORT.md for an automated GitHub issue triage and sandbox verification crew.',
    `Write a clean, concise Markdown report titled "Night Shift Morning Report - ${reportDate}".`,
    'Include sections for Shift Summary, Confirmed Bugs, Triaged / Parked Issues, and Crash Recoveries.',
    'Use only facts present in the JSON summary below; do not invent issues, metrics, or outcomes.',
    'If a section has no entries, state that none were recorded.',
    '',
    `JSON summary: ${JSON.stringify(summary, null, 2)}`,
    '',
    'Respond with strict JSON only: {"markdown":"<full MORNING_REPORT.md contents>"}.',
  ].join('\n');
}

async function callLLM(llmClient, prompt) {
  const request = {
    prompt,
    messages: [{ role: 'user', content: prompt }],
    schema: REPORT_SCHEMA,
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

  throw new Error('llmClient does not expose a supported method');
}

function extractReportText(raw) {
  if (typeof raw === 'string') {
    const text = stripCodeFence(raw);
    if (!text) {
      return '';
    }
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        const nested = extractReportText(parsed);
        if (nested) {
          return nested;
        }
      } catch (error) {
        log('ERROR', `Failed to parse report JSON from LLM; treating response as Markdown: ${getErrorMessage(error)}`);
      }
    }
    return text;
  }

  if (raw && typeof raw === 'object') {
    for (const key of ['markdown', 'report', 'text', 'content', 'data', 'result', 'output']) {
      if (raw[key] !== undefined && raw[key] !== null) {
        const nested = extractReportText(raw[key]);
        if (nested) {
          return nested;
        }
      }
    }
    if (Array.isArray(raw.choices)) {
      const content = raw.choices[0]?.message?.content;
      if (typeof content === 'string') {
        const nested = extractReportText(content);
        if (nested) {
          return nested;
        }
      }
    }
  }

  return '';
}

function stripCodeFence(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith('```')) {
    return trimmed;
  }
  return trimmed.replace(/^```[a-zA-Z0-9_-]*\n?/, '').replace(/```\s*$/, '').trim();
}

function buildFallbackMarkdown(summary) {
  const { shiftSummary, confirmedBugs, triagedIssues, crashRecoveries } = summary;
  const reportDate = shiftSummary.endedAt.slice(0, 10);
  const lines = [
    `# Night Shift Morning Report - ${reportDate}`,
    '',
    '## Shift Summary',
    '',
    `- **Target repo:** ${shiftSummary.targetRepo}`,
    `- **Started at:** ${shiftSummary.startedAt ?? 'n/a'}`,
    `- **Ended at:** ${shiftSummary.endedAt}`,
    `- **Cycles completed:** ${shiftSummary.cyclesCompleted}`,
    `- **Scanned:** ${shiftSummary.scanned}`,
    `- **Confirmed bugs:** ${shiftSummary.confirmedBugs}`,
    `- **Parked or skipped:** ${shiftSummary.parkedOrSkipped}`,
    `- **Crash recoveries:** ${shiftSummary.crashRecoveriesCount}`,
    '',
    '## Confirmed Bugs',
    '',
  ];
  appendConfirmedBugs(lines, confirmedBugs);
  lines.push('', '## Triaged / Parked Issues', '');
  appendTriagedIssues(lines, triagedIssues);
  lines.push('', '## Crash Recoveries', '');
  appendCrashRecoveries(lines, crashRecoveries);
  return lines.join('\n');
}

function appendConfirmedBugs(lines, issues) {
  if (issues.length === 0) {
    lines.push('No confirmed bugs recorded.');
    return;
  }
  for (const issue of issues) {
    lines.push(`### #${issue.issueNumber} - ${issue.title}`, '');
    lines.push(`- **Category:** ${issue.category}`);
    if (issue.confidence !== null) {
      lines.push(`- **Confidence:** ${issue.confidence}`);
    }
    if (issue.location) {
      lines.push(`- **Location:** \`${issue.location}\``);
    }
    if (issue.reproSteps) {
      lines.push(`- **Repro steps:** ${issue.reproSteps}`);
    }
    if (issue.updatedAt) {
      lines.push(`- **Updated:** ${issue.updatedAt}`);
    }
    if (issue.stackTrace) {
      lines.push('- **Stack trace:**', '', '```text', issue.stackTrace, '```');
    }
    lines.push('');
  }
}

function appendTriagedIssues(lines, issues) {
  if (issues.length === 0) {
    lines.push('No other triaged issues recorded.');
    return;
  }
  for (const issue of issues) {
    lines.push(`### #${issue.issueNumber} - ${issue.title}`, '');
    lines.push(`- **Category:** ${issue.category}`);
    lines.push(`- **State:** ${issue.state}`);
    if (issue.verdict) {
      lines.push(`- **Verdict:** ${issue.verdict}`);
    }
    if (issue.duplicateOf !== null) {
      lines.push(`- **Duplicate of:** #${issue.duplicateOf}`);
    }
    if (issue.confidence !== null) {
      lines.push(`- **Confidence:** ${issue.confidence}`);
    }
    if (issue.updatedAt) {
      lines.push(`- **Updated:** ${issue.updatedAt}`);
    }
    lines.push('');
  }
}

function appendCrashRecoveries(lines, recoveries) {
  if (recoveries.length === 0) {
    lines.push('No crash recoveries recorded.');
    return;
  }
  for (const item of recoveries) {
    lines.push(
      `- Issue #${item.issueNumber} - interrupted at ${item.interruptedStep ?? 'unknown'} - ${item.action ?? 'no action recorded'} (${item.recoveredAt ?? 'time unknown'})`,
    );
  }
}

function writeReportFile(markdown) {
  const content = markdown.endsWith('\n') ? markdown : `${markdown}\n`;
  fs.writeFileSync(REPORT_PATH, content, 'utf8');
}

async function upsertBriefingIssue({ octokit, owner, repo, state, markdown, endedAt }) {
  const hasIssue = state.reportIssueNumber !== null && state.reportIssueNumber !== undefined;
  if (!hasIssue) {
    const response = await requestWithRateLimit('create briefing issue', () =>
      octokit.rest.issues.create({
        owner,
        repo,
        title: `Night Shift Morning Report - ${endedAt.slice(0, 10)}`,
        body: markdown,
        labels: [REPORT_LABEL],
      }),
    );
    const issueNumber = extractIssueNumber(response);
    if (issueNumber === null) {
      throw new Error('GitHub did not return the created briefing issue number');
    }
    state.reportIssueNumber = issueNumber;
    saveState(state);
    log('REPORT', `Created briefing issue #${issueNumber}`);
    return true;
  }

  await requestWithRateLimit(`update briefing issue #${state.reportIssueNumber}`, () =>
    octokit.rest.issues.update({
      owner,
      repo,
      issue_number: state.reportIssueNumber,
      body: markdown,
    }),
  );
  log('REPORT', `Updated briefing issue #${state.reportIssueNumber}`);
  return true;
}

function extractIssueNumber(response) {
  const issue = response?.data ?? response;
  const number = issue?.number;
  return Number.isInteger(number) ? number : null;
}

function markIncludedIssuesReported(state, summary) {
  const timestamp = new Date().toISOString();
  const included = [...summary.confirmedBugs, ...summary.triagedIssues];
  for (const issue of included) {
    const saved = state.issues?.[String(issue.issueNumber)];
    if (!saved) {
      continue;
    }
    saved.state = 'REPORTED';
    saved.updatedAt = timestamp;
  }
  saveState(state);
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
