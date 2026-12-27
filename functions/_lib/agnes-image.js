/** @internal TeachAny 课件生图 — Agnes API 服务端中转 + 配额 */

export const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-TeachAny-Client',
  'Access-Control-Max-Age': '86400',
};

export const AGNES_MODEL = 'agnes-image-2.1-flash';
export const AGNES_API_URL = 'https://apihub.agnes-ai.com/v1/images/generations';

/** OpenRouter 兜底生图（Agnes 持续 429 时启用） */
export const OPENROUTER_IMAGE_MODEL = 'google/gemini-2.5-flash-image';
export const OPENROUTER_IMAGE_URL = 'https://openrouter.ai/api/v1/images';

/** Agnes 429 重试参数：上游按出口 IP 限流，单次 429 仅 ~10ms，重试即换骰子 */
const AGNES_RETRY_ATTEMPTS = 8;
const AGNES_RETRY_BASE_MS = 350;

const ALLOWED_SIZES = new Set(['512x512', '768x768', '1024x1024', '1024x768', '1280x768', '768x1280']);
const NO_TEXT_SUFFIX = '\n\nSTRICT: NO TEXT, NO LETTERS, NO NUMBERS, NO WATERMARK, no Chinese characters. Educational illustration only.';

export function jsonResponse(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });
}

export function getDb(env) {
  return env.TEACHANY_DB || env.DB || null;
}

export function getPerCourseLimit(env) {
  const n = parseInt(String(env.IMAGE_GEN_PER_COURSE_LIMIT || '3'), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 10) : 3;
}

export function getIpRpmLimit(env) {
  const n = parseInt(String(env.IMAGE_GEN_IP_RPM || '10'), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 60) : 10;
}

export function getIpDailyLimit(env) {
  const n = parseInt(String(env.IMAGE_GEN_IP_DAILY_LIMIT || '15'), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 200) : 15;
}

/** @param {string} raw */
export function normalizeCourseId(raw) {
  const id = String(raw || '').trim().toLowerCase();
  if (id === '_preflight_probe') return id;
  if (!/^[a-z0-9][a-z0-9_-]{2,79}$/.test(id)) return null;
  return id;
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ''));
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** @param {string} ip */
export async function hashIp(ip) {
  if (!ip || !crypto?.subtle) return '';
  return (await sha256Hex(ip)).slice(0, 24);
}

/** @param {string} prompt */
export function buildCoursewarePrompt(prompt) {
  const base = String(prompt || '').trim();
  if (!base) return '';
  const max = 1800;
  const clipped = base.length > max ? base.slice(0, max) + '…' : base;
  if (/NO TEXT|no text|无文字|禁止文字/i.test(clipped)) return clipped;
  return clipped + NO_TEXT_SUFFIX;
}

/** @param {string} size */
export function normalizeSize(size) {
  const s = String(size || '1280x768').trim().toLowerCase();
  return ALLOWED_SIZES.has(s) ? s : '1280x768';
}

/**
 * @param {import('@cloudflare/workers-types').D1Database} db
 * @param {string} courseId
 * @param {number} limit
 */
export async function getCourseQuota(db, courseId, limit) {
  const row = await db.prepare(
    'SELECT used_count FROM courseware_image_quota WHERE course_id = ?'
  ).bind(courseId).first();
  const used = Number(row?.used_count || 0);
  return { used, limit, remaining: Math.max(0, limit - used) };
}

/**
 * @param {import('@cloudflare/workers-types').D1Database} db
 * @param {string} ipHash
 * @param {number} rpmLimit
 */
export async function getIpUsageLastMinute(db, ipHash, rpmLimit) {
  if (!ipHash) return { count: 0, limit: rpmLimit, exceeded: false };
  const row = await db.prepare(`
    SELECT COUNT(*) AS cnt FROM courseware_image_gen_logs
    WHERE ip_hash = ? AND datetime(created_at) > datetime('now', '-1 minute')
  `).bind(ipHash).first();
  const count = Number(row?.cnt || 0);
  return { count, limit: rpmLimit, exceeded: count >= rpmLimit };
}

/**
 * 防止通过轮换随机 course_id 无限消耗 OpenRouter 生图额度
 * @param {import('@cloudflare/workers-types').D1Database} db
 * @param {string} ipHash
 * @param {number} dailyLimit
 */
export async function getIpUsageLastDay(db, ipHash, dailyLimit) {
  if (!ipHash) return { count: 0, limit: dailyLimit, exceeded: false };
  const row = await db.prepare(`
    SELECT COUNT(*) AS cnt FROM courseware_image_gen_logs
    WHERE ip_hash = ? AND (error IS NULL OR error = '') AND datetime(created_at) > datetime('now', '-1 day')
  `).bind(ipHash).first();
  const count = Number(row?.cnt || 0);
  return { count, limit: dailyLimit, exceeded: count >= dailyLimit };
}

/**
 * @param {import('@cloudflare/workers-types').D1Database} db
 * @param {string} courseId
 * @param {number} limit
 */
export async function reserveCourseImageSlot(db, courseId, limit) {
  try {
    const ins = await db.prepare(
      'INSERT INTO courseware_image_quota (course_id, used_count) VALUES (?, 1)'
    ).bind(courseId).run();
    if (ins.success) {
      return { reserved: true, used: 1, remaining: limit - 1 };
    }
  } catch (e) {
    if (!String(e?.message || e).includes('UNIQUE')) throw e;
  }

  const upd = await db.prepare(`
    UPDATE courseware_image_quota
    SET used_count = used_count + 1, updated_at = datetime('now')
    WHERE course_id = ? AND used_count < ?
  `).bind(courseId, limit).run();

  if ((upd.meta?.changes || 0) > 0) {
    const q = await getCourseQuota(db, courseId, limit);
    return { reserved: true, used: q.used, remaining: q.remaining };
  }

  const q = await getCourseQuota(db, courseId, limit);
  return { reserved: false, used: q.used, remaining: q.remaining };
}

/** @param {import('@cloudflare/workers-types').D1Database} db @param {string} courseId */
export async function releaseCourseImageSlot(db, courseId) {
  await db.prepare(`
    UPDATE courseware_image_quota
    SET used_count = CASE WHEN used_count > 0 THEN used_count - 1 ELSE 0 END,
        updated_at = datetime('now')
    WHERE course_id = ?
  `).bind(courseId).run();
}

/**
 * @param {import('@cloudflare/workers-types').D1Database} db
 * @param {object} entry
 */
export async function logImageGen(db, entry) {
  await db.prepare(`
    INSERT INTO courseware_image_gen_logs (
      course_id, slot, prompt, size, remote_url, latency_ms, error, ip_hash, user_agent
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    String(entry.courseId || '').slice(0, 80),
    String(entry.slot || '').slice(0, 32),
    String(entry.prompt || '').slice(0, 2000),
    String(entry.size || '').slice(0, 16),
    String(entry.remoteUrl || '').slice(0, 2000),
    entry.latencyMs == null ? null : Number(entry.latencyMs),
    String(entry.error || '').slice(0, 500),
    String(entry.ipHash || '').slice(0, 24),
    String(entry.userAgent || '').slice(0, 500),
  ).run();
}

/**
 * @param {Record<string,string>} env
 * @param {string} prompt
 * @param {string} size
 */
export async function callAgnesImage(env, prompt, size) {
  const apiKey = String(env.AGNES_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('AGNES_API_KEY not configured on server');
    err.status = 503;
    throw err;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);

  try {
    const resp = await fetch(AGNES_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: AGNES_MODEL,
        prompt,
        n: 1,
        size,
      }),
      signal: controller.signal,
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = data?.error?.message || data?.error || JSON.stringify(data).slice(0, 300);
      const err = new Error(`Agnes HTTP ${resp.status}: ${msg}`);
      err.status = resp.status === 429 ? 429 : 502;
      throw err;
    }

    const url = data?.data?.[0]?.url;
    if (!url) {
      const err = new Error('Agnes response missing image url');
      err.status = 502;
      throw err;
    }

    return { url, model: AGNES_MODEL, raw: data };
  } catch (e) {
    if (e?.name === 'AbortError') {
      const err = new Error('Agnes image generation timeout (120s)');
      err.status = 504;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Agnes 带重试版本：上游按出口 IP 限流（429 瞬时返回），
 * 每次重试都会换 Cloudflare 出口 IP 重新掷骰，实测约 8-15% 单次成功率。
 * @param {Record<string,string>} env
 * @param {string} prompt
 * @param {string} size
 */
export async function callAgnesImageWithRetry(env, prompt, size) {
  let lastErr = null;
  for (let attempt = 1; attempt <= AGNES_RETRY_ATTEMPTS; attempt++) {
    try {
      return await callAgnesImage(env, prompt, size);
    } catch (e) {
      lastErr = e;
      const retryable = e?.status === 429 || e?.status === 502 || e?.status === 504;
      if (!retryable || attempt === AGNES_RETRY_ATTEMPTS) break;
      await sleep(AGNES_RETRY_BASE_MS + Math.floor(Math.random() * 500));
    }
  }
  throw lastErr;
}

/**
 * OpenRouter 兜底生图：返回 data URL（b64_json 形式）。
 * @param {Record<string,string>} env
 * @param {string} prompt
 * @param {string} size  如 1280x768 / 1024x1024
 */
export async function callOpenRouterImage(env, prompt, size) {
  const apiKey = String(env.OPENROUTER_KEY || env.OPENROUTER_API_KEY || '').trim();
  if (!apiKey) {
    const err = new Error('OPENROUTER_KEY not configured on server');
    err.status = 503;
    throw err;
  }

  const [w, h] = String(size || '1280x768').split('x').map((n) => parseInt(n, 10) || 0);
  const ratio = h > 0 ? w / h : 1;
  let aspect = '1:1';
  if (ratio >= 1.6) aspect = '16:9';
  else if (ratio >= 1.2) aspect = '4:3';
  else if (ratio <= 0.62) aspect = '9:16';
  else if (ratio <= 0.85) aspect = '3:4';

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);

  try {
    const resp = await fetch(OPENROUTER_IMAGE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: OPENROUTER_IMAGE_MODEL,
        prompt,
        n: 1,
        resolution: '1K',
        aspect_ratio: aspect,
        output_format: 'png',
      }),
      signal: controller.signal,
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const msg = data?.error?.message || data?.error || JSON.stringify(data).slice(0, 300);
      const err = new Error(`OpenRouter HTTP ${resp.status}: ${msg}`);
      err.status = resp.status === 429 ? 429 : 502;
      throw err;
    }

    const item = data?.data?.[0];
    if (!item?.b64_json) {
      const err = new Error('OpenRouter response missing b64_json');
      err.status = 502;
      throw err;
    }

    const mediaType = item.media_type || 'image/png';
    return {
      url: `data:${mediaType};base64,${item.b64_json}`,
      model: OPENROUTER_IMAGE_MODEL,
      raw: { usage: data?.usage || null },
    };
  } catch (e) {
    if (e?.name === 'AbortError') {
      const err = new Error('OpenRouter image generation timeout (120s)');
      err.status = 504;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timeout);
  }
}
