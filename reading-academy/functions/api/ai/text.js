import { CORS, json, readJson, getClientIp, checkDailyQuota, runText } from '../../_lib/ai.js';

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestPost(context) {
  const body = await readJson(context.request);
  if (!body || !Array.isArray(body.messages) || !body.messages.length) {
    return json({ ok: false, error: 'INVALID_MESSAGES', message: 'messages 必须是非空数组' }, 400);
  }

  const messages = body.messages
    .filter((m) => m && (m.role === 'system' || m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-6)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 8000) }));
  if (!messages.length) {
    return json({ ok: false, error: 'INVALID_MESSAGES', message: 'messages 格式不正确' }, 400);
  }

  const ip = getClientIp(context.request);
  const quota = await checkDailyQuota(context.env, 'text', ip, 200);
  if (!quota.ok) {
    return json({ ok: false, error: 'RATE_LIMIT', message: '今天生成次数已达上限，请明天再试', ...quota }, 429);
  }

  try {
    const result = await runText(context.env, {
      messages,
      temperature: Number.isFinite(Number(body.temperature)) ? Math.min(Math.max(Number(body.temperature), 0), 1.5) : 0.7,
      max_tokens: Math.min(Math.max(parseInt(body.max_tokens, 10) || 4000, 200), 6000),
    });
    return json({ ok: true, ...result });
  } catch (e) {
    return json({ ok: false, error: 'TEXT_FAILED', message: e?.message || String(e) }, e?.status || 502);
  }
}
