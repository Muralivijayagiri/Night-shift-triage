import { log } from './logger.js';

const PROVIDER_ORDER = [
  { name: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', modelEnv: 'OPENROUTER_MODEL', defaultModel: 'openai/gpt-4o-mini', prefix: 'openrouter' },
  { name: 'groq', apiKeyEnv: 'GROQ_API_KEY', modelEnv: 'GROQ_MODEL', defaultModel: 'openai/gpt-oss-120b', prefix: 'groq' },
  { name: 'xai', apiKeyEnv: 'XAI_API_KEY', modelEnv: 'XAI_MODEL', defaultModel: 'grok-4', prefix: 'xai' },
  { name: 'gemini', apiKeyEnv: 'GEMINI_API_KEY', modelEnv: 'GEMINI_MODEL', defaultModel: 'gemini-3.5-flash', prefix: 'google' },
  { name: 'openai', apiKeyEnv: 'OPENAI_API_KEY', modelEnv: 'OPENAI_MODEL', defaultModel: 'gpt-4o-mini', prefix: 'openai' },
];
const FALLBACK_STATUSES = new Set([401, 403, 429]);
const OMEGA_CORE_MODULE = '@future-agi/omega-core';
const OMEGA_SDK_MODULE = '@future-agi/omega-sdk';

let cachedClient = null;

export function hasConfiguredProvider(env = process.env) {
  return getConfiguredProviders(env).length > 0;
}

export function getConfiguredProviders(env = process.env) {
  return PROVIDER_ORDER
    .map((entry) => {
      const apiKey = readEnv(env, entry.apiKeyEnv);
      if (!apiKey) {
        return null;
      }
      const model = readEnv(env, entry.modelEnv) || entry.defaultModel;
      return { ...entry, apiKey, model, spec: buildModelSpec(entry.prefix, model) };
    })
    .filter(Boolean);
}

export async function resolveLlmClient(client) {
  if (client && (typeof client.generateJSON === 'function' || typeof client.complete === 'function')) {
    return client;
  }
  return getLlmClient();
}

export async function getLlmClient() {
  if (!cachedClient) {
    cachedClient = await createLlmClient();
  }
  return cachedClient;
}

export async function createLlmClient({ env = process.env, appFactory } = {}) {
  const providers = getConfiguredProviders(env);
  if (providers.length === 0) {
    log('ERROR', 'No LLM provider configured; set one of OPENROUTER_API_KEY, GROQ_API_KEY, XAI_API_KEY, GEMINI_API_KEY, OPENAI_API_KEY');
    return createUnavailableClient();
  }

  const factory = appFactory ?? await loadOmegaAppFactory();
  if (!factory) {
    return createUnavailableClient();
  }

  let activeIndex = 0;
  let lastSuccessSpec = null;
  const apps = new Map();

  async function getApp(index) {
    if (!apps.has(index)) {
      apps.set(index, await factory(providers[index]));
    }
    return apps.get(index);
  }

  async function runRequest(request) {
    let lastError = null;
    const orderedIndexes = providers.map((_, offset) => (activeIndex + offset) % providers.length);

    for (const index of orderedIndexes) {
      const entry = providers[index];
      let app;
      try {
        app = await getApp(index);
      } catch (error) {
        lastError = error;
        log('ERROR', `LLM provider ${entry.spec} initialization failed: ${getErrorMessage(error)}; trying next provider`);
        continue;
      }

      try {
        const result = await app.runJson(extractPrompt(request), { output: request?.schema ?? {} });
        activeIndex = index;
        if (lastSuccessSpec !== entry.spec) {
          log('LLM', `LLM provider succeeded: ${entry.spec}`);
          lastSuccessSpec = entry.spec;
        }
        return result?.value ?? result?.json ?? result;
      } catch (error) {
        lastError = error;
        const status = getHttpStatus(error);
        if (!FALLBACK_STATUSES.has(status)) {
          throw error;
        }
        const tag = status === 429 ? 'RATE_LIMIT' : 'ERROR';
        log(tag, `LLM provider ${entry.spec} failed with HTTP ${status}; falling back to next provider`);
      }
    }

    if (lastError) {
      log('ERROR', `All configured LLM providers failed: ${getErrorMessage(lastError)}`);
      throw lastError;
    }
    throw new Error('No configured LLM provider succeeded');
  }

  return {
    generateJSON: (request) => runRequest(request),
    complete: (request) => runRequest(request),
  };
}

async function loadOmegaAppFactory() {
  try {
    const [coreModule, sdkModule] = await Promise.all([
      import(OMEGA_CORE_MODULE),
      import(OMEGA_SDK_MODULE),
    ]);
    const createOmega = sdkModule?.createOmega ?? coreModule?.createOmega;
    const agent = sdkModule?.agent ?? coreModule?.agent;
    const createProviderFromModel = coreModule?.createProviderFromModel ?? sdkModule?.createProviderFromModel;
    if (typeof createOmega !== 'function' || typeof agent !== 'function' || typeof createProviderFromModel !== 'function') {
      log('ERROR', 'Omega framework API is unavailable (need createOmega, agent, and createProviderFromModel)');
      return null;
    }
    return (entry) => {
      const provider = createProviderFromModel(entry.spec, { apiKey: entry.apiKey });
      const omegaAgent = agent({
        name: 'night-shift-reasoner',
        instructions: 'You are a precise assistant. Always respond with strict JSON matching the requested output schema.',
        model: provider.id,
        tools: [],
      });
      return createOmega({
        providers: [provider],
        agents: [omegaAgent],
        defaultAgent: omegaAgent.spec.id,
      });
    };
  } catch (error) {
    log('ERROR', `Failed to load Omega framework modules: ${getErrorMessage(error)}`);
    return null;
  }
}

function createUnavailableClient() {
  const fail = () => {
    throw new Error('no LLM provider is available');
  };
  return { generateJSON: fail, complete: fail };
}

function extractPrompt(request) {
  if (typeof request === 'string') {
    return request;
  }
  if (typeof request?.prompt === 'string' && request.prompt.trim()) {
    return request.prompt;
  }
  const messages = Array.isArray(request?.messages) ? request.messages : [];
  return messages
    .map((message) => (typeof message === 'string' ? message : message?.content ?? ''))
    .join('\n');
}

function getHttpStatus(error) {
  const candidates = [
    error?.status,
    error?.statusCode,
    error?.response?.status,
    error?.cause?.status,
    error?.cause?.statusCode,
  ];
  const numeric = candidates.find((value) => Number.isInteger(value));
  if (numeric !== undefined) {
    return numeric;
  }
  const text = [error?.message, error?.cause?.message].filter(Boolean).join(' ');
  const match = text.match(/\b(401|403|429)\b/);
  return match ? Number(match[1]) : null;
}

function readEnv(env, name) {
  const value = env?.[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : '';
}

function buildModelSpec(prefix, model) {
  return model.startsWith(`${prefix}:`) ? model : `${prefix}:${model}`;
}

function getErrorMessage(error) {
  return error?.message ?? String(error);
}
