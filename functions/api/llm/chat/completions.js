/**
 * TeachAny LLM Proxy — Cloudflare Pages Function
 *
 * 路由：POST /api/llm/chat/completions
 * API Key 仅存服务端环境变量，供 AI 学伴 / 站内页面中转。
 *
 * 安全防护：
 *   1. Origin / Referer 白名单（拒绝第三方站点跨域或无来源脚本盗刷；内部脚本可凭 X-Proxy-Token 放行）
 *   2. 模型白名单（仅允许教学用的低成本模型，阻止透传高价模型）
 *   3. 输入消息数 / 总字符数 / max_tokens 硬上限，仅透传安全字段（禁止 n 倍增等参数）
 *   4. 基于 CF-Connecting-IP 的每分钟滑动窗口限流
 */

import {
  BACKENDS,
  inferBackendIdForModel,
} from '../../../_lib/llm-backends.js';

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

/** @type {Map<string, number[]>} */
const ipWindowMap = new Map();

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (origin === 'null') return true; // 兼容离线下载的本地 HTML 课件（file://）
  return (
    /^https:\/\/([a-z0-9-]+\.)?teachany\.cn$/i.test(origin)
    || /^https:\/\/([a-z0-9-]+\.)?teachany-courseware\.pages\.dev$/i.test(origin)
    || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  );
}

function isAllowedReferer(referer) {
  if (!referer) return false;
  try {
    const origin = new URL(referer).origin;
    return origin !== 'null' && isAllowedOrigin(origin);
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
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Backend, X-Title, X-OpenRouter-Title, X-Proxy-Token',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function jsonWithCors(request, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeadersFor(request),
      ...extra,
    },
  });
}

function hasValidProxyToken(request, env) {
  const configured = [env?.LLM_PROXY_TOKEN, env?.PBL_LOG_TOKEN]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  if (!configured.length) return false;

  const headerToken = String(request.headers.get('X-Proxy-Token') || '').trim();
  const auth = String(request.headers.get('Authorization') || '').trim();
  const bearer = auth.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : '';
  return configured.includes(headerToken) || (bearer && configured.includes(bearer));
}

function checkIpRateLimit(request, env) {
  const limit = Math.max(1, Number(env?.LLM_PROXY_IP_RPM) || DEFAULT_IP_RPM);
  const ip = (
    request.headers.get('CF-Connecting-IP')
    || String(request.headers.get('X-Forwarded-For') || '').split(',')[0].trim()
    || 'unknown'
  );
  const now = Date.now();
  const cutoff = now - RATE_WINDOW_MS;

  if (ipWindowMap.size > 2000) {
    for (const [k, stamps] of ipWindowMap.entries()) {
      const kept = stamps.filter((t) => t > cutoff);
      if (kept.length) ipWindowMap.set(k, kept);
      else ipWindowMap.delete(k);
    }
  }

  const recent = (ipWindowMap.get(ip) || []).filter((t) => t > cutoff);
  if (recent.length >= limit) {
    const oldest = recent[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000));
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
    if (typeof msg.content === 'string') {
      total += msg.content.length;
    } else if (Array.isArray(msg.content)) {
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

/** OpenRouter 已下线的 :free → 同 slug 付费版（兼容旧客户端） */
function normalizeUpstreamModel(model, backendId) {
  const m = String(model || '').trim();
  if (!m) return m;
  if (backendId === 'openrouter' && m.endsWith(':free')) {
    return m.slice(0, -5);
  }
  if (m === 'qwen/qwen3-next-80b-a3b-instruct:free') {
    return 'qwen/qwen3-next-80b-a3b-instruct';
  }
  return m;
}

export async function onRequestOptions(context) {
  const { request } = context;
  const origin = request.headers.get('Origin') || '';
  if (origin && !isAllowedOrigin(origin)) {
    return new Response(null, { status: 403 });
  }
  return new Response(null, { status: 204, headers: corsHeadersFor(request) });
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const cors = corsHeadersFor(request);
  const trustedClient = hasValidProxyToken(request, env);

  // 1. 来源校验（防止第三方站点或无来源公网脚本白嫖代理）
  if (!trustedClient) {
    const origin = request.headers.get('Origin') || '';
    const referer = request.headers.get('Referer') || '';
    const originOk = origin ? isAllowedOrigin(origin) : isAllowedReferer(referer);
    if (!originOk) {
      return jsonWithCors(request, { error: 'Forbidden: origin not allowed' }, 403);
    }

    // 2. 每 IP 滑动窗口限流
    const rl = checkIpRateLimit(request, env);
    if (!rl.allowed) {
      return jsonWithCors(
        request,
        { error: `Too many requests (limit ${rl.limit}/min per IP)` },
        429,
        { 'Retry-After': String(rl.retryAfterSec) },
      );
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonWithCors(request, { error: 'Invalid JSON body' }, 400);
  }

  // 3. 输入校验（消息数与总字符数上限）
  if (!Array.isArray(body?.messages) || body.messages.length === 0) {
    return jsonWithCors(request, { error: 'messages must be a non-empty array' }, 400);
  }
  if (body.messages.length > MAX_MESSAGES) {
    return jsonWithCors(request, { error: `Too many messages (max ${MAX_MESSAGES})` }, 400);
  }
  const totalChars = countMessageChars(body.messages);
  if (totalChars < 0) {
    return jsonWithCors(request, { error: 'Invalid message format' }, 400);
  }
  if (totalChars > MAX_TOTAL_CHARS) {
    return jsonWithCors(request, { error: `Input too large (max ${MAX_TOTAL_CHARS} chars)` }, 400);
  }

  const rawModel = body.model || '';
  const backendId = request.headers.get('X-Backend')
    || inferBackendIdForModel(rawModel)
    || 'openrouter';
  const backend = BACKENDS[backendId] || BACKENDS.openrouter;

  const apiKey = env[backend.envKey];
  if (!apiKey) {
    return jsonWithCors(request, { error: `Backend "${backendId}" not configured` }, 503);
  }

  const resolvedModel = normalizeUpstreamModel(rawModel, backendId) || backend.defaultModel;

  // 4. 模型白名单（禁止匿名请求透传高价模型）
  if (!trustedClient && !ALLOWED_MODELS.has(resolvedModel)) {
    return jsonWithCors(
      request,
      { error: `Model "${resolvedModel}" is not allowed on public proxy` },
      403,
    );
  }

  // 5. 仅透传白名单字段 + 限制 max_tokens，防止 n 倍增等滥用
  const requestedMaxTokens = Number(body.max_tokens);
  const safeMaxTokens = Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0
    ? Math.min(Math.floor(requestedMaxTokens), MAX_OUTPUT_TOKENS)
    : 2000;

  const forwardBody = {
    model: resolvedModel,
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

  const endpoint = `${backend.baseUrl.replace(/\/$/, '')}/chat/completions`;

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...(backend.extraHeaders || {}),
  };
  const title = request.headers.get('X-Title') || request.headers.get('X-OpenRouter-Title');
  if (title && backendId === 'openrouter') {
    headers['X-Title'] = String(title).slice(0, 100);
    headers['HTTP-Referer'] = headers['HTTP-Referer'] || 'https://www.teachany.cn';
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 60000);

  try {
    let resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(forwardBody),
      signal: controller.signal,
    });

    // 若上游仍报 free unavailable，再剥一次 :free 重试
    if (!resp.ok && backendId === 'openrouter') {
      const errText = await resp.clone().text().catch(() => '');
      if (/unavailable for free/i.test(errText) && String(forwardBody.model).endsWith(':free')) {
        forwardBody.model = String(forwardBody.model).slice(0, -5);
        resp = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(forwardBody),
          signal: controller.signal,
        });
      }
    }

    const contentType = resp.headers.get('content-type') || 'application/json';

    if (!resp.ok) {
      const data = await resp.text();
      console.error(`[LLM Proxy] ${backend.name} ${resp.status}: ${data.slice(0, 300)}`);
      return new Response(data, {
        status: resp.status,
        headers: { 'Content-Type': contentType, ...cors },
      });
    }

    if (forwardBody.stream && resp.body) {
      return new Response(resp.body, {
        status: resp.status,
        headers: {
          ...cors,
          'Content-Type': contentType,
          'X-Backend': backendId,
          'X-Model': forwardBody.model,
        },
      });
    }

    const data = await resp.text();
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        ...cors,
        'X-Backend': backendId,
        'X-Model': forwardBody.model,
      },
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      return jsonWithCors(request, { error: `Backend "${backendId}" timed out (60s)` }, 504);
    }
    return jsonWithCors(request, { error: err.message }, 502);
  } finally {
    clearTimeout(timeout);
  }
}

export async function onRequestGet(context) {
  const { request } = context;
  const models = Object.entries(BACKENDS).map(([id, b]) => ({
    id,
    name: b.name,
    model: b.defaultModel,
  }));
  return jsonWithCors(request, { data: models, allowed_models: Array.from(ALLOWED_MODELS) });
}
