/** @internal TeachAny LLM 后端配置（仅 Pages Functions，不对外暴露） */

export const BACKENDS = {
  siliconflow: {
    name: '硅基流动 DeepSeek-V4-Flash',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'deepseek-ai/DeepSeek-V4-Flash',
    envKey: 'SILICONFLOW_KEY',
    extraHeaders: {},
  },
  paratera: {
    name: '并行超算 GLM-4-Flash',
    baseUrl: 'https://llmapi.paratera.com/v1',
    defaultModel: 'GLM-4-Flash',
    envKey: 'PARATERA_KEY',
    extraHeaders: {},
  },
  openrouter: {
    name: 'OpenRouter Qwen3 Next 80B',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'qwen/qwen3-next-80b-a3b-instruct',
    envKey: 'OPENROUTER_KEY',
    extraHeaders: {
      'HTTP-Referer': 'https://www.teachany.cn',
      'X-Title': 'TeachAny-PBL',
    },
  },
};

/** @param {string} model */
export function inferBackendIdForModel(model) {
  const m = String(model || '').trim();
  if (!m) return 'openrouter';
  if (!m.includes('/')) return 'paratera';
  // 硅基流动命名优先（区分大小写：Qwen/ 归硅基，小写 qwen/ 归 OpenRouter）
  if (/^(deepseek-ai|Qwen|THUDM|zai-org|baidu|Pro)\//.test(m)) {
    return 'siliconflow';
  }
  // OpenRouter 命名：qwen/、deepseek/、google/、anthropic/ 等
  if (/^(qwen|deepseek|google|anthropic|openai|meta-llama|z-ai|tencent|moonshotai|mistralai)\//i.test(m)) {
    return 'openrouter';
  }
  return 'openrouter';
}

/** PBL 主模型（OpenRouter；:free 已于 2026-07 下线） */
export const PBL_PRIMARY_MODEL = 'qwen/qwen3-next-80b-a3b-instruct';

/**
 * PBL 专用模型链（默认链；前端可选模型时用户指定模型优先）
 * 可通过环境变量 PBL_MODEL_OVERRIDE 临时锁定单模型做 A/B
 *
 * 默认顺序：
 * 1. OpenRouter Qwen3 Next 80B — PBL 主模型
 * 2. 硅基 DeepSeek-V4-Flash — 兜底
 * 3. GLM-4-Flash — 并行超算兜底
 */
export const PBL_MODEL_CHAIN = [
  { backendId: 'openrouter', model: PBL_PRIMARY_MODEL },
  { backendId: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4-Flash' },
  { backendId: 'paratera', model: 'GLM-4-Flash' },
];

/** match / verify-relevance / refine：默认同主链，可通过 PBL_MATCH_MODEL 覆盖 */
export const PBL_MATCH_MODEL_CHAIN = [
  { backendId: 'openrouter', model: PBL_PRIMARY_MODEL },
  { backendId: 'siliconflow', model: 'deepseek-ai/DeepSeek-V4-Flash' },
  { backendId: 'paratera', model: 'GLM-4-Flash' },
];

const PBL_STRONG_STAGES = new Set([
  'decompose', 'match', 'propose-curriculum', 'validate-match',
  'verify-relevance', 'review-curriculum', 'review-decompose', 'refine',
]);

/** @param {Record<string,string>} env */
export function resolvePBLModelChain(env = {}) {
  const override = String(env.PBL_MODEL_OVERRIDE || '').trim();
  if (override) {
    return [{ backendId: inferBackendIdForModel(override), model: override }];
  }
  return PBL_MODEL_CHAIN;
}

/** @param {Record<string,string>} env @param {string} stage */
export function resolvePBLStageModelChain(env = {}, stage = '') {
  if (!PBL_STRONG_STAGES.has(stage)) return resolvePBLModelChain(env);
  const matchOverride = String(env.PBL_MATCH_MODEL || env.PBL_MODEL_OVERRIDE || '').trim();
  if (matchOverride) {
    return [{ backendId: inferBackendIdForModel(matchOverride), model: matchOverride }];
  }
  return PBL_MATCH_MODEL_CHAIN;
}

/** 前端服务商 id → 服务端 backendId（preset/custom 走模型推断） */
const PROVIDER_BACKEND = {
  siliconflow: 'siliconflow',
  paratera: 'paratera',
  openrouter: 'openrouter',
};

/** 服务端 Key 允许调用的公共模型白名单（防外部通过自定义 model 参数透传高价模型） */
export const ALLOWED_SERVER_MODELS = new Set([
  'qwen/qwen3-next-80b-a3b-instruct',
  'z-ai/glm-4.5-air',
  'google/gemini-2.5-flash',
  'deepseek-ai/DeepSeek-V4-Flash',
  'deepseek-ai/DeepSeek-V4-Pro',
  'deepseek-ai/DeepSeek-V3',
  'Qwen/Qwen3-235B-A22B',
  'THUDM/GLM-4-9B-0414',
  'GLM-4-Flash',
  'DeepSeek-V3.2',
  'DeepSeek-R1',
  'GLM-4.7',
  'GLM-5',
]);

/**
 * 用户自选模型优先，再拼接默认兜底链（去重）
 * 非白名单模型自动回退到服务端默认链，避免服务端 Key 被透传至任意高价模型。
 * @param {Record<string,string>} env
 * @param {string} userModel
 * @param {string} [providerId] 用户选择的服务商（非 preset 时优先于模型名推断）
 */
export function buildUserModelChain(env, userModel, providerId = '') {
  const m = String(userModel || '').trim().replace(/:free$/i, '');
  const pid = String(providerId || '').trim();
  if (!m && !pid) return resolvePBLModelChain(env);

  const forcedBackend = PROVIDER_BACKEND[pid];
  const model = m || BACKENDS[forcedBackend]?.defaultModel || '';
  if (!model || !ALLOWED_SERVER_MODELS.has(model)) return resolvePBLModelChain(env);

  const backendId = forcedBackend || inferBackendIdForModel(model);
  const chain = [{ backendId, model }];
  for (const item of resolvePBLModelChain(env)) {
    if (item.model !== model) chain.push(item);
  }
  return chain;
}

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Backend, X-Title, X-OpenRouter-Title',
  'Access-Control-Max-Age': '86400',
};

export function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS, ...extra },
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function callSingleModel(env, backendId, model, messages, opts) {
  const backend = BACKENDS[backendId];
  if (!backend) throw new Error(`Unknown backend: ${backendId}`);

  const apiKey = env[backend.envKey];
  if (!apiKey) {
    const err = new Error(`Backend "${backendId}" not configured`);
    err.status = 503;
    throw err;
  }

  const baseUrl = backend.baseUrl.replace(/\/$/, '');
  const endpoint = /\/chat\/completions/.test(baseUrl)
    ? baseUrl
    : `${baseUrl}/chat/completions`;

  const body = {
    model,
    messages,
    stream: false,
    temperature: opts.temperature ?? 0.2,
    max_tokens: opts.maxTokens ?? 4500,
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 55000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(backend.extraHeaders || {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await resp.text();
    if (!resp.ok) {
      const err = new Error(`LLM ${resp.status} (${backendId}/${model})`);
      err.status = resp.status;
      err.body = text.slice(0, 400);
      throw err;
    }
    const data = JSON.parse(text);
    const message = data.choices?.[0]?.message || {};
    const content = message.content || message.reasoning || message.reasoning_content || '';
    if (!content) {
      const err = new Error(`LLM empty response (${backendId}/${model})`);
      err.status = 502;
      throw err;
    }
    return content;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * @param {Record<string,string>} env
 * @param {object[]} messages
 * @param {{ maxTokens?: number, temperature?: number, modelChain?: {backendId:string,model:string}[], timeoutMs?: number }} opts
 * @returns {Promise<{ content: string, model: string, backendId: string }>}
 */
export async function callBackendLLM(env, messages, opts = {}) {
  const chain = opts.modelChain || resolvePBLModelChain(env);
  let lastError;

  for (let i = 0; i < chain.length; i++) {
    const { backendId, model } = chain[i];
    try {
      const content = await callSingleModel(env, backendId, model, messages, opts);
      return { content, model, backendId };
    } catch (e) {
      lastError = e;
      // 402/401：Key 余额不足或失效，降级到链上下一个后端
      const retryable = e.status === 402 || e.status === 401
        || e.status === 429 || e.status === 503 || e.status === 502
        || e.status === 404
        || e.name === 'AbortError';
      if (retryable && i < chain.length - 1) {
        await sleep(Math.min(4000 + i * 2000, 12000));
        continue;
      }
      if (!retryable) throw e;
    }
  }

  throw lastError || new Error('LLM failed');
}
