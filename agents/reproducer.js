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
const FILE_LOCATION_PATTERN = /((?:[A-Za-z]:[\\/][^\s:()]+)|(?:[^\s:()]+\.(?:js|mjs|cjs))):(\d+):(\d+)/;

export async function runReproducer({ bug, state, llmClient, memoryClient }) {
  state.issues ??= {};
  const activeLlm = await resolveLlmClient(llmClient);
  const startTime = Date.now();
  const sandboxPath = path.join(os.tmpdir(), `sandbox-${bug.issueNumber}-${startTime}`);
  let result;
  let sandboxCreated = false;

  try {
    fs.mkdirSync(sandboxPath);
    sandboxCreated = true;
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

    setActiveStep(state, 'GENERATING_TEST');
    const generated = await generateReproScript(activeLlm, bug);
    writeReproScript(sandboxPath, generated.script);

    setActiveStep(state, 'RUNNING_TEST');
    result = await runReproTest({ bug, sandboxPath, llmClient: activeLlm, state, generated });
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
      sandboxPath,
    });
    result.durationMs = Date.now() - startTime;

    saveIssueResult(state, bug, result);
    saveState(state);
    log('VERDICT', `Issue #${bug.issueNumber}: ${result.verdict}`);
    await saveMemory(memoryClient, buildMemoryPayload(bug, state, result));
    return result;
  } finally {
    if (sandboxCreated) {
      cleanupSandbox(sandboxPath);
    }
    state.activeJob = null;
    saveState(state);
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

async function runReproTest({ bug, sandboxPath, llmClient, state, generated }) {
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
  });
  writeReproScript(sandboxPath, current.script);

  const secondRun = await executeReproScript(sandboxPath);
  return resultFromRun(secondRun, current.reproSteps, sandboxPath);
}

function writeReproScript(sandboxPath, script) {
  fs.writeFileSync(path.join(sandboxPath, REPRO_SCRIPT), script, 'utf8');
}

async function generateReproScript(llmClient, bug, correction = null) {
  const prompt = buildReproPrompt(bug, correction);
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

function buildReproPrompt(bug, correction) {
  const lines = [
    'Write a minimal, self-contained Node.js script named repro_issue.js that reproduces the issue below.',
    'If the script creates an HTTP server, wrap the fetch/request call in try { ... } finally { server.close(); } so the server never hangs.',
    'If the bug is reproduced, throw an Error or exit with a non-zero code. If it is not reproduced, print a message and exit with code 0.',
    'Use only installed repository dependencies and Node built-ins. Do not modify existing repository source files.',
    '',
    `Title: ${bug.title ?? ''}`,
    `Body: ${bug.body ?? '(empty)'}`,
    `Category: ${bug.category ?? 'bug'}`,
    `Reasoning: ${bug.reasoning ?? ''}`,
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
    { cwd: sandboxPath, env: buildScrubbedEnv() },
    TEST_TIMEOUT_MS,
  );
}

function buildScrubbedEnv() {
  return {
    PATH: process.env.PATH,
    NODE_ENV: 'test',
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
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
    const match = line.trim().match(/^at\s+(?:.*\()?([^\s()]+\.(?:js|mjs|cjs)):\d+:\d+\)?$/);
    if (match) {
      return match[1];
    }
  }
  return null;
}

function extractLocation(stackTrace, sandboxPath) {
  if (typeof stackTrace !== 'string' || !stackTrace) {
    return null;
  }
  for (const line of stackTrace.split('\n')) {
    if (line.includes(REPRO_SCRIPT)) {
      continue;
    }
    const match = line.match(FILE_LOCATION_PATTERN);
    if (!match) {
      continue;
    }
    const filePath = normalizeLocationPath(match[1], sandboxPath);
    return `${filePath}:${match[2]}:${match[3]}`;
  }
  return null;
}

function normalizeLocationPath(filePath, sandboxPath) {
  if (path.isAbsolute(filePath)) {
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
      killProcessTree(child).finally(() => {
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
