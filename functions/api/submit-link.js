/**
 * 同源转发：/api/submit-link → https://teachany-community.pages.dev/api/submit-link
 * 让主站 www.teachany.cn 与 teachany-courseware.pages.dev 在国内网络下无需直连 *.pages.dev
 */
const UPSTREAM = "https://teachany-community.pages.dev/api/submit-link";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
};

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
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
      JSON.stringify({ ok: false, code: "UPSTREAM_ERROR", message: `投稿服务转发失败：${err?.message || err}` }),
      { status: 502, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } }
    );
  }
}
