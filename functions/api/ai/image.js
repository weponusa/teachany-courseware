import { CORS, json, readJson, getClientIp, checkDailyQuota, runImage } from '../../_lib/ai.js';

function makeId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost(context) {
  const body = await readJson(context.request);
  const prompt = String(body?.prompt || '').trim();
  if (prompt.length < 4) {
    return json({ ok: false, error: 'INVALID_PROMPT', message: 'prompt 过短' }, 400);
  }

  const ip = getClientIp(context.request);
  const quota = await checkDailyQuota(context.env, 'image', ip, 40);
  if (!quota.ok) {
    return json({ ok: false, error: 'RATE_LIMIT', message: '今天生图次数已达上限，请明天再试', ...quota }, 429);
  }

  try {
    const cleaned = prompt.slice(0, 600);
    const result = await runImage(context.env, { prompt: cleaned });

    // 服务端直接存入 KV，只把短 URL 返回给浏览器（避免把 700KB+ base64 经慢链路传给前端）
    const kv = context.env.COMMUNITY_GAMES;
    if (kv && typeof result.url === 'string' && result.url.startsWith('data:image/')) {
      try {
        const id = makeId();
        await kv.put(`community:img:${id}`, result.url, { metadata: { createdAt: Date.now(), model: result.model } });
        return json({
          ok: true,
          url: `/api/game-images?id=${id}`,
          id,
          model: result.model,
          provider: result.provider,
          remaining: Math.max(0, quota.limit - quota.used),
        });
      } catch (_) {
        // KV 写入失败时退回 data URL
      }
    }

    return json({ ok: true, ...result, remaining: Math.max(0, quota.limit - quota.used) });
  } catch (e) {
    return json({ ok: false, error: 'IMAGE_FAILED', message: e?.message || String(e) }, e?.status || 502);
  }
}
