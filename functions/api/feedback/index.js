const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store"
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function csvEscape(value) {
  if (value === null || value === undefined) return "";
  const text = String(value);
  if (/[,"\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

function getDb(env) {
  return env.TEACHANY_DB || env.DB || env.FEEDBACK_DB || null;
}

async function sha256Hex(text) {
  const encoder = new TextEncoder();
  const data = encoder.encode(String(text || ""));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

async function hashIp(ip) {
  if (!ip || !crypto?.subtle) return "";
  return (await sha256Hex(ip)).slice(0, 24);
}

function getFeedbackConfigFromManifest(manifest) {
  const cfg = manifest?.feedback || {};
  return {
    passwordSha256: String(cfg.password_sha256 || manifest?.feedback_password_sha256 || "").trim().toLowerCase(),
    passwordHint: String(cfg.password_hint || manifest?.feedback_password_hint || "").trim(),
    requirePassword: Boolean(cfg.require_password || cfg.password_sha256 || manifest?.feedback_password_sha256)
  };
}

const COURSE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,119}$/i;

function hasAdminFeedbackToken(request, env) {
  const configured = [env.FEEDBACK_ADMIN_TOKEN, env.PBL_LOG_TOKEN, env.LLM_PROXY_TOKEN]
    .map(v => String(v || "").trim())
    .filter(Boolean);
  if (!configured.length) return false;
  const url = new URL(request.url);
  const queryToken = String(url.searchParams.get("token") || "").trim();
  const headerToken = String(request.headers.get("X-Feedback-Token") || request.headers.get("X-PBL-Log-Token") || "").trim();
  const auth = String(request.headers.get("Authorization") || "").trim();
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return [queryToken, headerToken, bearer].some(t => t && configured.includes(t));
}

async function loadCourseManifest(request, courseId) {
  if (!courseId || !COURSE_ID_RE.test(courseId)) return null;
  const origin = new URL(request.url).origin;
  const directPath = `community/${encodeURIComponent(courseId)}/manifest.json`;
  try {
    const directRes = await fetch(`${origin}/${directPath}`, { cf: { cacheTtl: 60 } });
    if (directRes.ok) return await directRes.json();
  } catch (error) {
    // 回退查 registry.json
  }
  let path = "";
  try {
    const regRes = await fetch(`${origin}/registry.json`, { cf: { cacheTtl: 300 } });
    if (regRes.ok) {
      const registry = await regRes.json();
      const course = (registry.courses || []).find(item => item.id === courseId || item.course_id === courseId);
      if (course && course.path) path = String(course.path).replace(/^\/+|\/+$/g, "");
    }
  } catch (error) {
    return null;
  }
  if (!path || path === `community/${courseId}`) return null;
  try {
    const res = await fetch(`${origin}/${path}/manifest.json`, { cf: { cacheTtl: 60 } });
    if (!res.ok) return null;
    return await res.json();
  } catch (error) {
    return null;
  }
}

async function assertFeedbackPassword(request, courseId, body) {
  const manifest = await loadCourseManifest(request, courseId);
  const cfg = getFeedbackConfigFromManifest(manifest);
  if (!cfg.requirePassword || !cfg.passwordSha256) {
    return { ok: true, passwordProtected: false };
  }
  const provided = String(body.feedback_password || body.feedbackPassword || "").trim();
  if (!provided) {
    return {
      ok: false,
      status: 403,
      body: {
        ok: false,
        error: "FEEDBACK_PASSWORD_REQUIRED",
        message: cfg.passwordHint ? `本课件需要反馈密码。提示：${cfg.passwordHint}` : "本课件需要反馈密码，请向老师获取。",
        password_required: true,
        password_hint: cfg.passwordHint
      }
    };
  }
  const actual = await sha256Hex(provided);
  if (actual !== cfg.passwordSha256) {
    return {
      ok: false,
      status: 403,
      body: {
        ok: false,
        error: "INVALID_FEEDBACK_PASSWORD",
        message: "反馈密码不正确，请向老师确认后再提交。",
        password_required: true,
        password_hint: cfg.passwordHint
      }
    };
  }
  return { ok: true, passwordProtected: true };
}

function sanitizeRawBody(body) {
  const copy = { ...body };
  delete copy.feedback_password;
  delete copy.feedbackPassword;
  return copy;
}

async function handlePost(request, env) {
  const db = getDb(env);
  if (!db) {
    return jsonResponse({
      ok: false,
      error: "D1_NOT_CONFIGURED",
      message: "TeachAny Feedback API 已部署，但还没有绑定 Cloudflare D1 数据库。请在 Pages 项目中绑定变量名 TEACHANY_DB。"
    }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch (error) {
    return jsonResponse({ ok: false, error: "INVALID_JSON", message: "请求体需要是 JSON。" }, 400);
  }

  const courseId = String(body.course_id || body.courseId || "").trim();
  if (!courseId || !COURSE_ID_RE.test(courseId)) {
    return jsonResponse({ ok: false, error: "INVALID_COURSE_ID", message: "缺少或非法的 course_id。" }, 400);
  }

  const passwordCheck = await assertFeedbackPassword(request, courseId, body);
  if (!passwordCheck.ok) return jsonResponse(passwordCheck.body, passwordCheck.status);

  const understood = body.understood === true || body.understood === "true" || body.understood === "yes" ? 1 : 0;
  const ipHash = await hashIp(request.headers.get("CF-Connecting-IP") || "");
  const rawJson = JSON.stringify(sanitizeRawBody(body)).slice(0, 12000);

  const stmt = db.prepare(`
    INSERT INTO feedback_entries (
      course_id, course_name, node_id, subject, grade,
      learner_name, class_name, understood, difficulty,
      pre_score, post_score, hardest_part, reflection, contact,
      user_agent, ip_hash, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    courseId,
    String(body.course_name || body.courseName || "").slice(0, 200),
    String(body.node_id || body.nodeId || "").slice(0, 120),
    String(body.subject || "").slice(0, 80),
    String(body.grade || "").slice(0, 40),
    String(body.learner_name || body.learnerName || "").slice(0, 120),
    String(body.class_name || body.className || "").slice(0, 120),
    understood,
    String(body.difficulty || "").slice(0, 40),
    body.pre_score === "" || body.pre_score === undefined ? null : Number(body.pre_score),
    body.post_score === "" || body.post_score === undefined ? null : Number(body.post_score),
    String(body.hardest_part || body.hardestPart || "").slice(0, 1000),
    String(body.reflection || "").slice(0, 2000),
    String(body.contact || "").slice(0, 200),
    String(request.headers.get("User-Agent") || "").slice(0, 500),
    ipHash,
    rawJson
  );

  const result = await stmt.run();
  return jsonResponse({ ok: true, id: result.meta?.last_row_id || null, password_protected: passwordCheck.passwordProtected });
}

async function handleGet(request, env) {
  const db = getDb(env);
  if (!db) {
    return jsonResponse({
      ok: false,
      error: "D1_NOT_CONFIGURED",
      message: "TeachAny Feedback API 已部署，但还没有绑定 Cloudflare D1 数据库。请在 Pages 项目中绑定变量名 TEACHANY_DB。"
    }, 503);
  }

  const url = new URL(request.url);
  const courseId = url.searchParams.get("course_id") || "";
  const format = url.searchParams.get("format") || "json";
  const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "100", 10), 1), 1000);

  // 鉴权：保护学生姓名、班级、联系方式等 PII，禁止未授权全库读取或 CSV 导出。
  // 放行条件二选一：① 有效管理员 Token；② 指定 course_id 且提供该课件匹配的反馈密码。
  const isAdmin = hasAdminFeedbackToken(request, env);
  if (!isAdmin) {
    if (!courseId || !COURSE_ID_RE.test(courseId)) {
      return jsonResponse({
        ok: false,
        error: "UNAUTHORIZED",
        message: "查询学生反馈需要管理员 Token，或提供具体 course_id 与对应课件反馈密码。",
      }, 403);
    }
    const providedPw = String(
      request.headers.get("X-Feedback-Password") || url.searchParams.get("password") || ""
    ).trim();
    const manifest = await loadCourseManifest(request, courseId);
    const cfg = getFeedbackConfigFromManifest(manifest);
    if (!cfg.passwordSha256 || !providedPw || (await sha256Hex(providedPw)) !== cfg.passwordSha256) {
      return jsonResponse({
        ok: false,
        error: "UNAUTHORIZED",
        message: "无权查看该课件的学生反馈，请提供管理员 Token 或正确的课件反馈密码。",
      }, 403);
    }
  }

  let query = "SELECT id, created_at, course_id, course_name, node_id, subject, grade, learner_name, class_name, understood, difficulty, pre_score, post_score, hardest_part, reflection, contact FROM feedback_entries";
  const binds = [];
  if (courseId) {
    query += " WHERE course_id = ?";
    binds.push(courseId);
  }
  query += " ORDER BY datetime(created_at) DESC LIMIT ?";
  binds.push(limit);

  const result = await db.prepare(query).bind(...binds).all();
  const rows = result.results || [];

  if (format === "csv") {
    const fields = ["id", "created_at", "course_id", "course_name", "node_id", "subject", "grade", "learner_name", "class_name", "understood", "difficulty", "pre_score", "post_score", "hardest_part", "reflection", "contact"];
    const csv = [fields.join(",")].concat(rows.map(row => fields.map(field => csvEscape(row[field])).join(","))).join("\n");
    return new Response(csv, {
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": "attachment; filename=teachany-feedback.csv"
      }
    });
  }

  return jsonResponse({ ok: true, count: rows.length, rows });
}

export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (request.method === "POST") return handlePost(request, env);
  if (request.method === "GET") return handleGet(request, env);
  return jsonResponse({ ok: false, error: "METHOD_NOT_ALLOWED" }, 405);
}
