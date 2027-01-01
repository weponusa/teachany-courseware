/**
 * 同源转发：/api/like → https://teachany-community.pages.dev/api/like
 * 支持 GET /api/like?ids=... 与 POST /api/like {course_id}
 */
const UPSTREAM = "https://teachany-community.pages.dev/api/like";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

export async function onRequestGet({ request }) {
  try {
    const url = new URL(request.url);
    const upstream = await fetch(`${UPSTREAM}${url.search}`, { method: "GET" });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: {
        ...CORS,
        "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, message: `点赞查询转发失败：${err?.message || err}` }),
      { status: 502, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } }
    );
  }
}

export async function onRequestPost({ request }) {
  try {
    const body = await request.text();
    const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
    const headers = { "Content-Type": "application/json; charset=utf-8" };
    if (ip) headers["X-Forwarded-For"] = ip;

    const upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers,
      body,
    });
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: {
        ...CORS,
        "Content-Type": upstream.headers.get("content-type") || "application/json; charset=utf-8",
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ ok: false, message: `点赞写入转发失败：${err?.message || err}` }),
      { status: 502, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } }
    );
  }
}
