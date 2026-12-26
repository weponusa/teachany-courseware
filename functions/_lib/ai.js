/**
 * 阅读学院自制游戏 — 免费 AI 代理（Workers AI 为主，OpenRouter 可选兜底）
 *
 * 为什么需要代理：
 *   1. 前端直连第三方模型会把密钥暴露在页面里，且 apihub.agnes-ai.com 目前已对本账号限流/封禁；
 *   2. Cloudflare Pages Functions 可直接绑定 Workers AI（免费额度 10,000 neurons/天），走站内同源接口最稳。
 *
 * 端点：
 *   POST /api/ai/text    { messages, temperature?, max_tokens? } → { ok, content, model, provider }
 *   POST /api/ai/image   { prompt, size? }                        → { ok, url, model, provider }
 *     url 为 data:image/jpeg;base64,...（前端会压缩并转存到 /api/game-images）
 */

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

export const WORKERS_AI_TEXT_MODELS = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
];
export const WORKERS_AI_IMAGE_MODEL = '@cf/black-forest-labs/flux-1-schnell';
export const OPENROUTER_TEXT_MODEL = 'google/gemma-4-31b-it:free';
export const OPENROUTER_IMAGE_MODEL = 'google/gemini-2.5-flash-image';

function extractAiContent(r) {
  if (!r) return '';
  if (typeof r.response === 'string') return r.response;
  const c = r?.choices?.[0]?.message?.content;
  if (typeof c === 'string') return c;
  if (r.response && typeof r.response === 'object') return JSON.stringify(r.response);
  return '';
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });
}

export async function readJson(request) {
  try {
    return await request.json();
  } catch (_) {
    return null;
  }
}

export function getClientIp(request) {
  return request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
}

/** KV 日限额（每 IP 每天）：图片 40 张、文本 200 次 */
export async function checkDailyQuota(env, kind, ip, limit) {
  const kv = env.COMMUNITY_GAMES;
  if (!kv) return { ok: true, used: 0, limit };
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const key = `ai:quota:${kind}:${day}:${ip}`;
  let used = 0;
  try {
    used = parseInt((await kv.get(key)) || '0', 10) || 0;
    if (used >= limit) return { ok: false, used, limit };
    await kv.put(key, String(used + 1), { expirationTtl: 172800 });
  } catch (_) {
    return { ok: true, used: 0, limit };
  }
  return { ok: true, used: used + 1, limit };
}

/** 文本生成：Workers AI 免费模型链 → OpenRouter 免费模型兜底 */
export async function runText(env, { messages, temperature = 0.7, max_tokens = 4000 }) {
  const errors = [];

  if (env.AI) {
    for (const model of WORKERS_AI_TEXT_MODELS) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const r = await env.AI.run(model, { messages, temperature, max_tokens });
          const content = extractAiContent(r);
          if (content.trim()) {
            return { content, model, provider: 'workers-ai' };
          }
          errors.push(`${model}: empty content`);
          break;
        } catch (e) {
          errors.push(`${model}: ${e?.message || e}`);
          if (attempt === 2) break;
        }
      }
    }
  } else {
    errors.push('workers-ai: AI binding missing');
  }

  const orKey = String(env.OPENROUTER_API_KEY || env.OPENROUTER_KEY || '').trim();
  if (orKey) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 45000);
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${orKey}` },
        body: JSON.stringify({ model: OPENROUTER_TEXT_MODEL, messages, temperature, max_tokens }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      const data = await resp.json().catch(() => ({}));
      const content = data?.choices?.[0]?.message?.content || '';
      if (resp.ok && content.trim()) {
        return { content, model: OPENROUTER_TEXT_MODEL, provider: 'openrouter' };
      }
      errors.push(`openrouter: HTTP ${resp.status} ${data?.error?.message || ''}`.trim());
    } catch (e) {
      errors.push(`openrouter: ${e?.message || e}`);
    }
  }

  const err = new Error(`文本生成失败（${errors.join(' | ') || '无可用模型'}）`);
  err.status = 502;
  throw err;
}

function toDataUrl(b64, mediaType = 'image/jpeg') {
  const s = String(b64 || '');
  if (!s) return '';
  if (s.startsWith('data:')) return s;
  return `data:${mediaType};base64,${s}`;
}

/** 生图：Workers AI flux-1-schnell → OpenRouter gemini-flash-image 兜底 */
export async function runImage(env, { prompt }) {
  const finalPrompt = `${prompt}, children's storybook illustration, warm colors, soft lighting, kid-friendly picture book art style, no text, no letters, no watermark`;
  const errors = [];

  if (env.AI) {
    try {
      const r = await env.AI.run(WORKERS_AI_IMAGE_MODEL, { prompt: finalPrompt, steps: 4 });
      if (r?.image) {
        return { url: toDataUrl(r.image, 'image/jpeg'), model: WORKERS_AI_IMAGE_MODEL, provider: 'workers-ai' };
      }
      errors.push('workers-ai: empty image');
    } catch (e) {
      errors.push(`workers-ai: ${e?.message || e}`);
    }
  } else {
    errors.push('workers-ai: AI binding missing');
  }

  const orKey = String(env.OPENROUTER_API_KEY || env.OPENROUTER_KEY || '').trim();
  if (orKey) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 90000);
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${orKey}` },
        body: JSON.stringify({
          model: OPENROUTER_IMAGE_MODEL,
          modalities: ['image', 'text'],
          image_config: { aspect_ratio: '1:1' },
          messages: [{ role: 'user', content: finalPrompt }],
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      const data = await resp.json().catch(() => ({}));
      const imgUrl = data?.choices?.[0]?.message?.images?.[0]?.image_url?.url || '';
      if (resp.ok && imgUrl) {
        return { url: imgUrl, model: OPENROUTER_IMAGE_MODEL, provider: 'openrouter' };
      }
      errors.push(`openrouter: HTTP ${resp.status} ${data?.error?.message || ''}`.trim());
    } catch (e) {
      errors.push(`openrouter: ${e?.message || e}`);
    }
  }

  const err = new Error(`生图失败（${errors.join(' | ') || '无可用模型'}）`);
  err.status = 502;
  throw err;
}
