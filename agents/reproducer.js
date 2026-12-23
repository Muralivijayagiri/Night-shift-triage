import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { log } from '../utils/logger.js';
import { saveState } from '../utils/state.js';
import { resolveLlmClient } from '../utils/llm.js';

const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const NODE_BIN = 'node';
const CLONE_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 120_000;
const TEST_TIMEOUT_MS = 30_000;
const REPRO_SCRIPT = 'repro_issue.js';
const REPO_FILE_LIST_LIMIT = 400;
const PACKAGE_JSON_MAX_CHARS = 8000;
const MAX_SOURCE_SNIPPETS = 3;
const SOURCE_FILE_MAX_CHARS = 6000;
const EXCLUDED_REPO_DIRS = new Set(['node_modules', '.git']);
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const KEYWORD_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'then',
  'have', 'has', 'not', 'but', 'are', 'was', 'were', 'will', 'can', 'could',
  'should', 'would', 'does', 'did', 'bug', 'issue', 'error', 'errors', 'also',
  'after', 'before', 'while', 'only', 'some', 'more', 'than', 'them', 'they',
  'their', 'there', 'where', 'which', 'what', 'your', 'you', 'our', 'its',
  'use', 'using', 'used', 'get', 'set', 'new', 'old', 'all', 'any', 'one',
  'two', 'via', 'per', 'expected', 'actual', 'should', 'must', 'reproduce',
]);
const LLM_METHODS = ['generateJSON', 'completeJSON', 'generateStructured', 'generateObject', 'complete', 'generate'];
const MEMORY_METHODS = ['addMemory', 'save', 'store', 'remember', 'record', 'add'];
const REPRO_SCHEMA = {
  type: 'object',
  properties: {
    script: { type: 'string' },
    reproSteps: { type: 'string' },
  },
  required: ['script'],
  additionalProperties: false,
};
const SCRIPT_EXTENSION_PATTERN = /\.(?:js|mjs|cjs)$/;
const STACK_LOCATION_SUFFIX_PATTERN = /:(\d+):(\d+)\)?$/;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[A-Za-z]:[\\/]/;

export async function runReproducer({ bug, state, llmClient, memoryClient }) {
  state.issues ??= {};
  const activeLlm = await resolveLlmClient(llmClient);
  const startTime = Date.now();
  let sandboxPath = null;
  let result;
  let sandboxCreated = false;

  try {
    sandboxPath = fs.mkdtempSync(path.join(os.tmpdir(), `sandbox-${bug.issueNumber}-`));
    sandboxCreated = true;
    restrictSandboxPermissions(sandboxPath);
    state.activeJob = {
      issueNumber: bug.issueNumber,
      state: 'SANDBOX_RUNNING',
      step: 'CLONING_SANDBOX',
      sandboxPath,
      startedAt: new Date().toISOString(),
      retryCount: 0,
    };
    saveState(state);
    log('SANDBOX', `Issue #${bug.issueNumber}: CLONING_SANDBOX (${sandboxPath})`);

    await cloneRepository(bug, sandboxPath);

    setActiveStep(state, 'INSTALLING_DEPS');
    await installDependencies(sandboxPath);

    const repoContext = readRepoContext(sandboxPath, bug);
    setActiveStep(state, 'GENERATING_TEST');
    const generated = await generateReproScript(activeLlm, bug, null, repoContext);
    writeReproScript(sandboxPath, generated.script);

    setActiveStep(state, 'RUNNING_TEST');
    result = await runReproTest({ bug, sandboxPath, llmClient: activeLlm, state, generated, repoContext });
    result.durationMs = Date.now() - startTime;

    saveIssueResult(state, bug, result);
    saveState(state);
    log('VERDICT', `Issue #${bug.issueNumber}: ${result.verdict}`);
    await saveMemory(memoryClient, buildMemoryPayload(bug, state, result));
    return result;
  } catch (error) {
    log('ERROR', `Issue #${bug.issueNumber}: ${getErrorMessage(error)}`);
    result = buildResult({
      verdict: 'SANDBOX_ERROR',
      errorOrigin: 'SANDBOX',
      stackTrace: getErrorMessage(error),
      reproSteps: defaultReproSteps(bug),
      sandboxPath: sandboxPath ?? '',
    });
    result.durationMs = Date.now() - startTime;

    saveIssueResult(state, bug, result);
    saveState(state);
    log('VERDICT', `Issue #${bug.issueNumber}: ${result.verdict}`);
    await saveMemory(memoryClient, buildMemoryPayload(bug, state, result));
    return result;
  } finally {
    if (sandboxCreated && sandboxPath) {
      cleanupSandbox(sandboxPath);
    }
    state.activeJob = null;
    saveState(state);
  }
}

function restrictSandboxPermissions(sandboxPath) {
  if (process.platform === 'win32') {
    return;
  }
  try {
    fs.chmodSync(sandboxPath, 0o700);
  } catch (error) {
    log('ERROR', `Failed to restrict sandbox permissions (${sandboxPath}): ${getErrorMessage(error)}`);
  }
}

function setActiveStep(state, step) {
  if (!state.activeJob) {
    return;
  }
  state.activeJob.step = step;
  saveState(state);
  log('SANDBOX', `Issue #${state.activeJob.issueNumber}: ${step}`);
}

async function cloneRepository(bug, sandboxPath) {
  const result = await runCommand(
    'git',
    ['clone', '--depth', '1', bug.repoUrl, '.'],
    { cwd: sandboxPath },
    CLONE_TIMEOUT_MS,
  );
  assertCommandSuccess(result, 'git clone');
}

async function installDependencies(sandboxPath) {
  const args = ['install', '--no-audit', '--no-fund'];
  const invocation = process.platform === 'win32'
    ? { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', NPM_BIN, ...args] }
    : { command: NPM_BIN, args };
  const result = await runCommand(
    invocation.command,
    invocation.args,
    { cwd: sandboxPath },
    INSTALL_TIMEOUT_MS,
  );
  assertCommandSuccess(result, 'npm install');
}

function assertCommandSuccess(result, label) {
  if (result.timedOut) {
    throw new Error(`${label} timed out after ${result.timeoutMs}ms`);
  }
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout || result.error?.message || '').trim();
    throw new Error(`${label} failed${detail ? `: ${detail}` : ''}`);
  }
}

async function runReproTest({ bug, sandboxPath, llmClient, state, generated, repoContext }) {
  let current = generated;
  const firstRun = await executeReproScript(sandboxPath);
  const firstOutput = getCombinedOutput(firstRun);
  const firstResult = resultFromRun(firstRun, current.reproSteps, sandboxPath);
  if (firstResult.verdict !== 'SANDBOX_ERROR' || firstRun.timedOut || !isReproScriptError(firstOutput)) {
    return firstResult;
  }

  log('SANDBOX', `Issue #${bug.issueNumber}: repro_issue.js self-correction retry`);
  if (state.activeJob) {
    state.activeJob.retryCount = Number(state.activeJob.retryCount ?? 0) + 1;
    saveState(state);
  }

  current = await generateReproScript(llmClient, bug, {
    previousScript: current.script,
    previousError: firstOutput,
  }, repoContext);
  writeReproScript(sandboxPath, current.script);

  const secondRun = await executeReproScript(sandboxPath);
  return resultFromRun(secondRun, current.reproSteps, sandboxPath);
}

function writeReproScript(sandboxPath, script) {
  fs.writeFileSync(path.join(sandboxPath, REPRO_SCRIPT), script, 'utf8');
}

function readRepoContext(sandboxPath, bug) {
  const files = [];
  collectRepoFiles(sandboxPath, '', files);
  files.sort((a, b) => a.localeCompare(b));
  let packageJson = '';
  try {
    packageJson = fs.readFileSync(path.join(sandboxPath, 'package.json'), 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      log('ERROR', `Failed to read package.json: ${getErrorMessage(error)}`);
    }
  }
  let packageObj = null;
  if (packageJson) {
    try {
      packageObj = JSON.parse(packageJson);
    } catch (error) {
      log('ERROR', `Failed to parse package.json: ${getErrorMessage(error)}`);
    }
  }
  return {
    files,
    packageJson: packageJson.length > PACKAGE_JSON_MAX_CHARS
      ? `${packageJson.slice(0, PACKAGE_JSON_MAX_CHARS)}...`
      : packageJson,
    sourceSnippets: selectSourceSnippets(sandboxPath, files, packageObj, bug),
  };
}

function selectSourceSnippets(sandboxPath, files, packageObj, bug) {
  const sourceFiles = files.filter((file) => SOURCE_EXTENSIONS.has(path.posix.extname(file).toLowerCase()));
  if (sourceFiles.length === 0) {
    return [];
  }
  const mainEntry = resolveMainEntry(packageObj, sourceFiles);
  const keywords = extractKeywords(bug);
  const scored = [];

  for (const file of sourceFiles) {
    const excerpt = readFileExcerpt(sandboxPath, file);
    if (!excerpt) {
      continue;
    }
    const lowerFile = file.toLowerCase();
    const lowerContent = excerpt.text.toLowerCase();
    const isMainEntry = file === mainEntry;
    const isUnderSrc = lowerFile.startsWith('src/') || lowerFile.includes('/src/');
    const matchesPath = keywords.some((keyword) => lowerFile.includes(keyword));
    const matchesContent = keywords.some((keyword) => lowerContent.includes(keyword));
    if (!isMainEntry && !isUnderSrc && !matchesPath && !matchesContent) {
      continue;
    }
    let score = 0;
    if (isMainEntry) {
      score += 100;
    }
    if (isUnderSrc) {
      score += 15;
    }
    if (matchesPath) {
      score += 10;
    }
    if (matchesContent) {
      score += 3;
    }
    for (const keyword of keywords) {
      if (lowerFile.includes(keyword)) {
        score += 2;
      }
      if (lowerContent.includes(keyword)) {
        score += 1;
      }
    }
    scored.push({
      path: file,
      content: excerpt.text,
      truncated: excerpt.truncated,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return scored.slice(0, MAX_SOURCE_SNIPPETS).map((item) => ({
    path: item.path,
    content: item.content,
    truncated: item.truncated,
  }));
}

function resolveMainEntry(packageObj, files) {
  if (!packageObj || typeof packageObj !== 'object' || typeof packageObj.main !== 'string') {
    return null;
  }
  const raw = packageObj.main.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!raw) {
    return null;
  }
  const candidates = [raw];
  if (!path.posix.extname(raw)) {
    candidates.push(`${raw}.js`, `${raw}.mjs`, `${raw}.cjs`, `${raw}/index.js`);
  }
  const fileSet = new Set(files);
  return candidates.find((candidate) => fileSet.has(candidate)) ?? null;
}

function readFileExcerpt(sandboxPath, relativePath) {
  let fd = null;
  try {
    const fullPath = path.join(sandboxPath, ...relativePath.split('/'));
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) {
      return null;
    }
    const length = Math.min(stat.size, SOURCE_FILE_MAX_CHARS);
    const buffer = Buffer.alloc(length);
    fd = fs.openSync(fullPath, 'r');
    const bytesRead = fs.readSync(fd, buffer, 0, length, 0);
    return {
      text: buffer.subarray(0, bytesRead).toString('utf8'),
      truncated: stat.size > SOURCE_FILE_MAX_CHARS,
    };
  } catch (error) {
    log('ERROR', `Failed to read source file ${relativePath}: ${getErrorMessage(error)}`);
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (error) {
        log('ERROR', `Failed to close source file ${relativePath}: ${getErrorMessage(error)}`);
      }
    }
  }
}

function extractKeywords(bug) {
  const text = [bug?.title, bug?.body, bug?.reasoning]
    .filter((value) => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  const keywords = new Set();
  for (const word of text.match(/[a-z][a-z0-9_-]{2,}/g) ?? []) {
    if (word.length < 3 || KEYWORD_STOP_WORDS.has(word)) {
      continue;
    }
    keywords.add(word);
    if (word.endsWith('s') && word.length > 4) {
      keywords.add(word.slice(0, -1));
    }
    if (keywords.size >= 200) {
      break;
    }
  }
  return [...keywords];
}

function collectRepoFiles(rootDir, relativeDir, files) {
  if (files.length >= REPO_FILE_LIST_LIMIT) {
    return;
  }
  let entries;
  try {
    entries = fs.readdirSync(path.join(rootDir, relativeDir), { withFileTypes: true });
  } catch (error) {
    log('ERROR', `Failed to list repository directory ${relativeDir || '.'}: ${getErrorMessage(error)}`);
    return;
  }
  for (const entry of entries) {
    if (files.length >= REPO_FILE_LIST_LIMIT) {
      return;
    }
    if (entry.isDirectory()) {
      if (EXCLUDED_REPO_DIRS.has(entry.name)) {
        continue;
      }
      collectRepoFiles(rootDir, path.posix.join(relativeDir, entry.name), files);
    } else if (entry.isFile()) {
      files.push(path.posix.join(relativeDir, entry.name));
    }
  }
}

async function generateReproScript(llmClient, bug, correction = null, repoContext = null) {
  const prompt = buildReproPrompt(bug, correction, repoContext);
  const response = await callLLM(llmClient, prompt);
  const parsed = parseReproResponse(response);
  const script = parsed.script.trim();
  if (!script) {
    throw new Error('LLM returned an empty repro script');
  }
  return {
    script,
    reproSteps: parsed.reproSteps || defaultReproSteps(bug),
  };
}

function buildReproPrompt(bug, correction, repoContext) {
  const lines = [
    'Write a minimal, self-contained Node.js script named repro_issue.js that reproduces the issue below.',
    'If the script creates an HTTP server, wrap the fetch/request call in try { ... } finally { server.close(); } so the server never hangs.',
    'If the bug is reproduced, throw an Error or exit with a non-zero code. If it is not reproduced, print a message and exit with code 0.',
    'Use only installed repository dependencies and Node built-ins. Do not modify existing repository source files.',
    'ONLY import/require files that exist in the provided file list. Do NOT guess src/app if it is not listed.',
    '',
    `Title: ${bug.title ?? ''}`,
    `Body: ${bug.body ?? '(empty)'}`,
    `Category: ${bug.category ?? 'bug'}`,
    `Reasoning: ${bug.reasoning ?? ''}`,
    '',
    'Repository files (excluding node_modules and .git):',
    repoContext?.files?.length ? repoContext.files.join('\n') : '(none)',
    '',
    'package.json:',
    repoContext?.packageJson ? repoContext.packageJson : '(not present)',
    '',
    'Relevant repository source files (use these for the exact route path, HTTP method, and payload fields from the real code):',
    formatSourceSnippets(repoContext?.sourceSnippets),
    '',
    'Respond with strict JSON only: {"script":"<full repro_issue.js source>","reproSteps":"<short steps>"}.',
  ];

  if (correction) {
    lines.push(
      '',
      'The previous repro_issue.js failed in the script itself. Fix it and return a full replacement.',
      'Previous script:',
      correction.previousScript,
      'Previous error:',
      correction.previousError,
    );
  }
  return lines.join('\n');
}

function formatSourceSnippets(snippets) {
  if (!Array.isArray(snippets) || snippets.length === 0) {
    return '(none)';
  }
  return snippets
    .map((snippet) => `--- ${snippet.path}${snippet.truncated ? ' (truncated)' : ''} ---\n${snippet.content}`)
    .join('\n\n');
}

async function callLLM(llmClient, prompt) {
  if (!llmClient) {
    throw new Error('llmClient is required');
  }

  const request = {
    prompt,
    messages: [{ role: 'user', content: prompt }],
    schema: REPRO_SCHEMA,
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

function parseReproResponse(response) {
  if (response && typeof response === 'object') {
    if (typeof response.script === 'string') {
      return {
        script: stripCodeFence(response.script),
        reproSteps: typeof response.reproSteps === 'string' ? response.reproSteps : '',
      };
    }
    if (typeof response.code === 'string') {
      return {
        script: stripCodeFence(response.code),
        reproSteps: typeof response.reproSteps === 'string' ? response.reproSteps : '',
      };
    }
    if (response.data) {
      return parseReproResponse(response.data);
    }
    if (response.result) {
      return parseReproResponse(response.result);
    }
    if (response.output) {
      return parseReproResponse(response.output);
    }
    if (response.content) {
      return parseReproResponse(response.content);
    }
    if (response.choices) {
      const content = response.choices[0]?.message?.content;
      if (content) {
        return parseReproResponse(content);
      }
    }
  }

  if (typeof response === 'string') {
    const text = response.trim();
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object') {
          return parseReproResponse(parsed);
        }
      } catch (error) {
        log('ERROR', `Failed to parse repro script JSON: ${getErrorMessage(error)}`);
      }
    }
    return { script: stripCodeFence(text), reproSteps: '' };
  }

  throw new Error('LLM returned an invalid repro script response');
}

function stripCodeFence(value) {
  const trimmed = value.trim();
  if (!trimmed.startsWith('```')) {
    return trimmed;
  }
  return trimmed.replace(/^```[a-zA-Z0-9_-]*\n?/, '').replace(/```\s*$/, '').trim();
}

async function executeReproScript(sandboxPath) {
  return runCommand(
    NODE_BIN,
    [REPRO_SCRIPT],
    { cwd: sandboxPath, env: buildScrubbedEnv(sandboxPath) },
    TEST_TIMEOUT_MS,
  );
}

function buildScrubbedEnv(sandboxPath) {
  return {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    TEMP: sandboxPath,
    TMP: sandboxPath,
  };
}

function resultFromRun(run, reproSteps, sandboxPath) {
  const output = getCombinedOutput(run);
  if (run.timedOut) {
    return buildResult({
      verdict: 'SANDBOX_ERROR',
      errorOrigin: 'SANDBOX',
      stackTrace: output || 'repro_issue.js timed out',
      exitCode: null,
      reproSteps,
      sandboxPath,
    });
  }
  if (run.error && typeof run.error.code !== 'number') {
    return buildResult({
      verdict: 'SANDBOX_ERROR',
      errorOrigin: 'SANDBOX',
      stackTrace: output || getErrorMessage(run.error),
      exitCode: null,
      reproSteps,
      sandboxPath,
    });
  }
  if (run.exitCode === 0) {
    return buildResult({
      verdict: 'UNREPRODUCED',
      errorOrigin: 'NONE',
      stackTrace: output,
      exitCode: run.exitCode,
      reproSteps,
      sandboxPath,
    });
  }
  if (isReproScriptError(output)) {
    return buildResult({
      verdict: 'SANDBOX_ERROR',
      errorOrigin: 'SANDBOX',
      stackTrace: output,
      exitCode: run.exitCode,
      reproSteps,
      sandboxPath,
    });
  }
  return buildResult({
    verdict: 'CONFIRMED_BUG',
    errorOrigin: 'REPO_CODE',
    stackTrace: output,
    exitCode: run.exitCode,
    reproSteps,
    sandboxPath,
  });
}

function buildResult({ verdict, errorOrigin, stackTrace, exitCode, reproSteps, sandboxPath }) {
  const normalizedStack = stackTrace ?? '';
  return {
    verdict,
    errorOrigin,
    stackTrace: normalizedStack,
    reproSteps,
    location: extractLocation(normalizedStack, sandboxPath),
    reproScript: REPRO_SCRIPT,
    exitCode: exitCode ?? null,
    durationMs: 0,
  };
}

function getCombinedOutput(run) {
  if (!run) {
    return '';
  }
  return [run.stderr, run.stdout]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
    .trim();
}

function isReproScriptError(output) {
  if (!output) {
    return false;
  }
  const hasSyntaxError = /\bSyntaxError\b/.test(output);
  const hasModuleNotFound = /(?:ERR_)?MODULE_NOT_FOUND\b/.test(output);
  if (!hasSyntaxError && !hasModuleNotFound) {
    return false;
  }

  if (hasSyntaxError) {
    const syntaxFile = findSyntaxErrorFile(output);
    if (syntaxFile) {
      return syntaxFile.includes(REPRO_SCRIPT);
    }
  }

  if (hasModuleNotFound) {
    const missingFile = findRequireStackTop(output) ?? findFirstStackFrame(output);
    if (missingFile) {
      return missingFile.includes(REPRO_SCRIPT);
    }
  }

  return output.includes(REPRO_SCRIPT);
}

function findSyntaxErrorFile(output) {
  const lines = output.split('\n');
  const errorIndex = lines.findIndex((line) => /\bSyntaxError\b/.test(line));
  if (errorIndex === -1) {
    return null;
  }
  for (let index = errorIndex - 1; index >= 0; index -= 1) {
    const match = lines[index].trim().match(/^(.+\.(?:js|mjs|cjs)):\d+/);
    if (match) {
      return match[1];
    }
  }
  return null;
}

function findRequireStackTop(output) {
  const lines = output.split('\n');
  const stackIndex = lines.findIndex((line) => line.includes('Require stack:'));
  if (stackIndex === -1) {
    return null;
  }
  for (let index = stackIndex + 1; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.startsWith('- ')) {
      return line.slice(2).trim();
    }
    if (line) {
      break;
    }
  }
  return null;
}

function findFirstStackFrame(output) {
  for (const line of output.split('\n')) {
    const location = parseStackLocation(line);
    if (location) {
      return location.filePath;
    }
  }
  return null;
}

function parseStackLocation(line) {
  if (typeof line !== 'string') {
    return null;
  }
  const text = line.trim();
  if (!text.startsWith('at ')) {
    return null;
  }
  return parseLocationSuffix(text);
}

function parseLocationFromLine(line) {
  if (typeof line !== 'string') {
    return null;
  }
  return parseLocationSuffix(line.trim());
}

function parseLocationSuffix(text) {
  const suffix = text.match(STACK_LOCATION_SUFFIX_PATTERN);
  if (!suffix) {
    return null;
  }
  const candidate = extractLocationPath(text.slice(0, suffix.index));
  if (!candidate) {
    return null;
  }
  return {
    filePath: candidate,
    line: suffix[1],
    column: suffix[2],
  };
}

function extractLocationPath(prefix) {
  const trimmed = prefix.trim();
  const parenIndex = trimmed.lastIndexOf('(');
  let candidate;
  if (parenIndex !== -1) {
    candidate = trimmed.slice(parenIndex + 1).trim();
  } else {
    const tokens = trimmed.split(/\s+/);
    candidate = tokens[tokens.length - 1] ?? '';
  }
  if (!candidate || /[\s()]/.test(candidate)) {
    return null;
  }
  if (candidate.startsWith('file://')) {
    const withoutProtocol = candidate.slice('file://'.length);
    candidate = process.platform === 'win32' && /^\/[A-Za-z]:\//.test(withoutProtocol)
      ? withoutProtocol.slice(1)
      : withoutProtocol;
  }
  const isWindowsAbsolute = WINDOWS_ABSOLUTE_PATH_PATTERN.test(candidate);
  if (!isWindowsAbsolute && !SCRIPT_EXTENSION_PATTERN.test(candidate)) {
    return null;
  }
  if (candidate.includes(':') && !isWindowsAbsolute) {
    return null;
  }
  return candidate;
}

function extractLocation(stackTrace, sandboxPath) {
  if (typeof stackTrace !== 'string' || !stackTrace) {
    return null;
  }
  for (const line of stackTrace.split('\n')) {
    if (line.includes(REPRO_SCRIPT)) {
      continue;
    }
    const location = parseLocationFromLine(line);
    if (!location) {
      continue;
    }
    const filePath = normalizeLocationPath(location.filePath, sandboxPath);
    return `${filePath}:${location.line}:${location.column}`;
  }
  return null;
}

function normalizeLocationPath(filePath, sandboxPath) {
  if (sandboxPath && path.isAbsolute(filePath)) {
    const relative = path.relative(sandboxPath, filePath).replace(/\\/g, '/');
    if (relative && !relative.startsWith('..')) {
      return relative;
    }
  }
  return filePath.replace(/\\/g, '/');
}

function defaultReproSteps(bug) {
  if (typeof bug.body === 'string' && bug.body.trim()) {
    return bug.body.trim();
  }
  return bug.title ?? `Run ${NODE_BIN} ${REPRO_SCRIPT}`;
}

function saveIssueResult(state, bug, result) {
  const key = String(bug.issueNumber);
  const existing = state.issues[key] ?? {};
  state.issues[key] = {
    ...existing,
    issueNumber: bug.issueNumber,
    title: bug.title ?? existing.title ?? '',
    state: 'VERIFIED',
    verdict: result.verdict,
    stackTrace: result.stackTrace,
    reproSteps: result.reproSteps,
    location: result.location,
    updatedAt: new Date().toISOString(),
  };
}

function buildMemoryPayload(bug, state, result) {
  const existing = state.issues[String(bug.issueNumber)] ?? {};
  return {
    issueNumber: bug.issueNumber,
    verdict: result.verdict,
    confidence: existing.confidence ?? bug.confidence ?? 0,
    location: result.location,
    stackTrace: result.stackTrace,
    reproScript: result.reproScript,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    errorOrigin: result.errorOrigin,
    reproSteps: result.reproSteps,
  };
}

async function saveMemory(memoryClient, payload) {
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
    await method(payload);
  } catch (error) {
    log('ERROR', `Failed to save issue #${payload.issueNumber} to memory: ${getErrorMessage(error)}`);
  }
}

function runCommand(command, args, options, timeoutMs) {
  return new Promise((resolve) => {
    let child = null;
    let settled = false;
    let timedOut = false;
    let timer = null;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolve(result);
    };

    timer = setTimeout(() => {
      if (settled) {
        return;
      }
      timedOut = true;
      log('ERROR', `Command timed out after ${timeoutMs}ms: ${command}`);
      void killProcessTree(child).finally(() => {
        finish({
          exitCode: null,
          stdout: '',
          stderr: '',
          timedOut: true,
          error: new Error(`Command timed out after ${timeoutMs}ms`),
          timeoutMs,
        });
      });
    }, timeoutMs);

    try {
      child = execFile(
        command,
        args,
        { ...options, windowsHide: true },
        (error, stdout, stderr) => {
          if (timedOut) {
            return;
          }
          const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
          finish({
            exitCode,
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            timedOut: false,
            error: error ?? null,
            timeoutMs,
          });
        },
      );
    } catch (error) {
      finish({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        error,
        timeoutMs,
      });
    }
  });
}

function killProcessTree(child) {
  if (!child || !child.pid) {
    return Promise.resolve();
  }
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], (error) => {
        if (error) {
          log('ERROR', `Failed to kill process tree for pid ${child.pid}: ${getErrorMessage(error)}`);
        }
        resolve();
      });
    });
  }

  try {
    child.kill('SIGKILL');
  } catch (error) {
    log('ERROR', `Failed to kill process ${child.pid}: ${getErrorMessage(error)}`);
  }
  return Promise.resolve();
}

function cleanupSandbox(sandboxPath) {
  try {
    fs.rmSync(sandboxPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch (error) {
    const code = error.code ?? 'UNKNOWN';
    if (code === 'EBUSY') {
      log('ERROR', `Sandbox locked (EBUSY), cleanup skipped: ${sandboxPath}`);
    } else {
      log('ERROR', `Failed to remove sandbox ${sandboxPath}: ${getErrorMessage(error)}`);
    }
  }
}

function getErrorMessage(error) {
  return error?.message ?? String(error);
}
