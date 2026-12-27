/**
 * TeachAny LLM Proxy — Cloudflare Worker
 *
 * 把前端的 LLM API 调用转发到后端，API Key 存在 Worker Secrets 中。
 * 支持：Paratera GLM-4-Flash（默认）、OpenRouter 教学模型（备用）
 *
 * 安全防护（与 Pages Function /api/llm/chat/completions 对齐）：
 *   1. Origin / Referer 白名单（内部调用可凭 X-Proxy-Token 放行）
 *   2. 模型白名单（阻止透传高价模型）
 *   3. messages 条数 / 字符数 / max_tokens 硬上限，仅透传白名单字段
 *   4. 基于 CF-Connecting-IP 的每分钟滑动窗口限流
 */

const BACKENDS = {
  paratera: {
    name: '并行超算 GLM-4-Flash',
    baseUrl: 'https://llmapi.paratera.com/v1',
    defaultModel: 'GLM-4-Flash',
    secretKey: 'PARATERA_KEY',
    free: true,
  },
  openrouter: {
    name: 'OpenRouter 教学模型',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'qwen/qwen3-next-80b-a3b-instruct',
    secretKey: 'OPENROUTER_KEY',
    free: false,
    extraHeaders: {
      'HTTP-Referer': 'https://www.teachany.cn',
      'X-Title': 'TeachAny-PBL',
    },
  },
};

const ALLOWED_MODELS = new Set([
  'qwen/qwen3-next-80b-a3b-instruct',
  'deepseek-ai/DeepSeek-V4-Flash',
  'z-ai/glm-4.5-air',
  'google/gemini-2.5-flash',
  'GLM-4-Flash',
]);

const MAX_MESSAGES = 40;
const MAX_TOTAL_CHARS = 32000;
const MAX_OUTPUT_TOKENS = 4096;
const DEFAULT_IP_RPM = 20;
const RATE_WINDOW_MS = 60_000;
const ipWindowMap = new Map();

function isAllowedOrigin(origin) {
  if (!origin || origin === 'null') return false;
  return (
    /^https:\/\/([a-z0-9-]+\.)?teachany\.cn$/i.test(origin)
    || /^https:\/\/([a-z0-9-]+\.)?teachany-courseware\.pages\.dev$/i.test(origin)
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  );
}

function isAllowedReferer(referer) {
  if (!referer) return false;
  try {
    return isAllowedOrigin(new URL(referer).origin);
  } catch {
    return false;
  }
}

function corsHeadersFor(request) {
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = isAllowedOrigin(origin) ? origin : 'https://www.teachany.cn';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Backend, X-Proxy-Token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function corsResponse(request, body, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeadersFor(request), ...extraHeaders },
  });
}

function hasValidProxyToken(request, env) {
  const configured = [env?.LLM_PROXY_TOKEN, env?.PBL_LOG_TOKEN]
    .map(v => String(v || '').trim())
    .filter(Boolean);
  if (!configured.length) return false;
  const headerToken = String(request.headers.get('X-Proxy-Token') || '').trim();
  const auth = String(request.headers.get('Authorization') || '').trim();
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  return configured.includes(headerToken) || (bearer && configured.includes(bearer));
}

function checkIpRateLimit(request, env) {
  const limit = Math.max(1, Number(env?.LLM_PROXY_IP_RPM) || DEFAULT_IP_RPM);
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  if (ipWindowMap.size > 2000) {
    for (const [k, stamps] of ipWindowMap.entries()) {
      const kept = stamps.filter(t => t > cutoff);
      if (kept.length) ipWindowMap.set(k, kept);
      else ipWindowMap.delete(k);
    }
  }
  const recent = (ipWindowMap.get(ip) || []).filter(t => t > cutoff);
  if (recent.length >= limit) {
    const retryAfterSec = Math.max(1, Math.ceil((recent[0] + RATE_WINDOW_MS - now) / 1000));
    ipWindowMap.set(ip, recent);
    return { allowed: false, retryAfterSec, limit };
  }
  recent.push(now);
  ipWindowMap.set(ip, recent);
  return { allowed: true, retryAfterSec: 0, limit };
}

function countMessageChars(messages) {
  let total = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') return -1;
    if (typeof msg.content === 'string') total += msg.content.length;
    else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (typeof part === 'string') total += part.length;
        else if (part && typeof part.text === 'string') total += part.text.length;
        else total += JSON.stringify(part || '').length;
      }
    } else if (msg.content != null) {
      total += String(msg.content).length;
    }
    if (total > MAX_TOTAL_CHARS) return total;
  }
  return total;
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      const origin = request.headers.get('Origin') || '';
      if (origin && !isAllowedOrigin(origin)) return new Response(null, { status: 403 });
      return new Response(null, { status: 204, headers: corsHeadersFor(request) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/health') {
      return corsResponse(request, JSON.stringify({ ok: true, backends: Object.keys(BACKENDS) }));
    }

    if (path === '/v1/models' && request.method === 'GET') {
      const models = Object.entries(BACKENDS).map(([id, b]) => ({
        id,
        name: b.name,
        model: b.defaultModel,
        free: b.free,
      }));
      return corsResponse(request, JSON.stringify({ data: models, allowed_models: Array.from(ALLOWED_MODELS) }));
    }

    if (path === '/v1/chat/completions' && request.method === 'POST') {
      return handleChatCompletions(request, env);
    }

    return corsResponse(request, JSON.stringify({ error: 'Not found' }), 404);
  },
};

async function handleChatCompletions(request, env) {
  const trustedClient = hasValidProxyToken(request, env);
  if (!trustedClient) {
    const origin = request.headers.get('Origin') || '';
    const referer = request.headers.get('Referer') || '';
    const originOk = origin ? isAllowedOrigin(origin) : isAllowedReferer(referer);
    if (!originOk) {
      return corsResponse(request, JSON.stringify({ error: 'Forbidden: origin not allowed' }), 403);
    }
    const rl = checkIpRateLimit(request, env);
    if (!rl.allowed) {
      return corsResponse(
        request,
        JSON.stringify({ error: `Too many requests (limit ${rl.limit}/min per IP)` }),
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return corsResponse(request, JSON.stringify({ error: 'Invalid JSON body' }), 400);
  }

  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return corsResponse(request, JSON.stringify({ error: 'messages must be a non-empty array' }), 400);
  }
  if (body.messages.length > MAX_MESSAGES) {
    return corsResponse(request, JSON.stringify({ error: `Too many messages (max ${MAX_MESSAGES})` }), 400);
  }
  const totalChars = countMessageChars(body.messages);
  if (totalChars < 0) {
    return corsResponse(request, JSON.stringify({ error: 'Invalid message format' }), 400);
  }
  if (totalChars > MAX_TOTAL_CHARS) {
    return corsResponse(request, JSON.stringify({ error: `Input too large (max ${MAX_TOTAL_CHARS} chars)` }), 400);
  }

  const backendHint = request.headers.get('X-Backend') || new URL(request.url).searchParams.get('backend') || 'paratera';
  const backend = BACKENDS[backendHint] || BACKENDS.paratera;

  const apiKey = env[backend.secretKey];
  if (!apiKey) {
    return corsResponse(request, JSON.stringify({
      error: `Backend "${backendHint}" not configured. Secret "${backend.secretKey}" not set.`,
    }), 503);
  }

  const model = String(body.model || backend.defaultModel).trim();
  if (!trustedClient && !ALLOWED_MODELS.has(model)) {
    return corsResponse(request, JSON.stringify({
      error: `Model "${model}" is not allowed on public proxy`,
    }), 403);
  }

  const requestedMaxTokens = Number(body.max_tokens);
  const safeMaxTokens = Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0
    ? Math.min(Math.floor(requestedMaxTokens), MAX_OUTPUT_TOKENS)
    : 2000;

  const forwardBody = {
    model,
    messages: body.messages,
    stream: Boolean(body.stream),
    max_tokens: safeMaxTokens,
  };
  if (typeof body.temperature === 'number' && Number.isFinite(body.temperature)) {
    forwardBody.temperature = Math.min(Math.max(body.temperature, 0), 2);
  }
  if (typeof body.top_p === 'number' && Number.isFinite(body.top_p)) {
    forwardBody.top_p = Math.min(Math.max(body.top_p, 0), 1);
  }

  const forwardHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(backend.extraHeaders || {}),
  };

  const endpoint = `${backend.baseUrl}/chat/completions`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify(forwardBody),
      signal: controller.signal,
    });

    const data = await resp.text();
    if (!resp.ok) {
      console.error(`[LLM Proxy] ${backend.name} ${resp.status}: ${data.slice(0, 300)}`);
      return corsResponse(request, data, resp.status);
    }

    return corsResponse(request, data, 200, { 'X-Backend': backendHint, 'X-Model': model });
  } catch (err) {
    if (err.name === 'AbortError') {
      return corsResponse(request, JSON.stringify({ error: `Backend "${backendHint}" timed out (60s)` }), 504);
    }
    return corsResponse(request, JSON.stringify({ error: err.message }), 502);
  } finally {
    clearTimeout(timeout);
  }
}
