/**
 * 自制游戏插画存储（KV）
 *   POST /api/game-images  { dataUrl: "data:image/webp;base64,..." } → { ok, id, url: "/api/game-images?id=xxx" }
 *   GET  /api/game-images?id=xxx                                   → 图片字节
 */
const IMG_PREFIX = 'community:img:';
const MAX_BYTES = 1_800_000;

function cors() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors() },
  });
}

function makeId() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: cors() });
}

export async function onRequestGet(context) {
  const id = new URL(context.request.url).searchParams.get('id') || '';
  if (!/^[a-f0-9]{12}$/.test(id)) {
    return new Response('bad id', { status: 400, headers: cors() });
  }
  const kv = context.env.COMMUNITY_GAMES;
  const raw = kv ? await kv.get(`${IMG_PREFIX}${id}`) : null;
  if (!raw) return new Response('not found', { status: 404, headers: cors() });

  const match = raw.match(/^data:(image\/(?:png|jpeg|webp));base64,(.+)$/);
  if (!match) return new Response('bad image', { status: 500, headers: cors() });
  const bytes = Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      'Content-Type': match[1],
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': 'public, max-age=31536000, immutable',
      ...cors(),
    },
  });
}

export async function onRequestPost(context) {
  const kv = context.env.COMMUNITY_GAMES;
  if (!kv) return json({ ok: false, error: 'KV_NOT_BOUND' }, 503);

  let body;
  try {
    body = await context.request.json();
  } catch (_) {
    return json({ ok: false, error: 'INVALID_JSON' }, 400);
  }
  const dataUrl = String(body?.dataUrl || '');
  if (!/^data:image\/(png|jpeg|webp);base64,/.test(dataUrl)) {
    return json({ ok: false, error: 'INVALID_IMAGE' }, 400);
  }
  if (dataUrl.length > MAX_BYTES) {
    return json({ ok: false, error: 'IMAGE_TOO_LARGE', message: '图片过大（上限 1.8MB）' }, 413);
  }

  const id = makeId();
  await kv.put(`${IMG_PREFIX}${id}`, dataUrl, { metadata: { createdAt: Date.now() } });
  return json({ ok: true, id, url: `/api/game-images?id=${id}` });
}
