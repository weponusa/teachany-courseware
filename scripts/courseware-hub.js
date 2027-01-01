/**
 * TeachAny 课件中枢（Courseware Hub）v2.0
 *
 * 通用课件接口标准：聚合所有来源的课件，为知识图谱各页面提供统一查询、
 * 💗 评分与页内上传链接挂载自制课件能力。
 *
 * 数据源：
 *   1. registry.json — 官方/社区/用户外链课件（status: official / community）
 *   2. community/index.json — 社区共享课件（含 likes 字段）
 *   3. localStorage — 用户本地导入课件（TeachAnyImporter）+ 刚挂载外链缓存（15 分钟）
 *
 * 核心逻辑：
 *   - 按 node_id 聚合所有课件
 *   - 多个课件时，按心标（💗 likes）降序排列
 *   - 心标相同时，官方课件优先
 *   - 任意知识节点支持直接上传链接挂载自制课件（POST /api/submit-link）
 *   - 任意课件支持直接点 💗 评分（POST /api/like，全站实时同步与重排）
 *
 * API：
 *   TeachAnyHub.init() → Promise<void>
 *   TeachAnyHub.getAllCoursesForNode(nodeId) → Array<UnifiedCourse>
 *   TeachAnyHub.getBestCourseForNode(nodeId) → UnifiedCourse | null
 *   TeachAnyHub.getNodeCourseCount(nodeId) → number
 *   TeachAnyHub.hasAnyCourseware(nodeId) → boolean
 *   TeachAnyHub.likeCourse(courseId, triggerBtn?) → Promise<{ok, likes, already?}>
 *   TeachAnyHub.hasUserLiked(courseId) → boolean
 *   TeachAnyHub.getLikeCount(courseId) → number
 *   TeachAnyHub.renderLikeButtonHtml(courseId, fallbackLikes?) → string
 *   TeachAnyHub.renderNodeCoursewareHtml(nodeId, opts?) → string
 *   TeachAnyHub.openMountLinkModal(opts) → void
 *   TeachAnyHub.registerMountedCourse(entry) → UnifiedCourse
 */

/* ─── 常量 ────────────────────────────────────── */
const HUB_REGISTRY_URL = './registry.json';
const HUB_COMMUNITY_URL = './community/index.json';
const HUB_LESSON_INDEX_URL = './data/lessons/index.json';
const HUB_COURSEWARE_BASE_URL = 'https://www.teachany.cn';
const HUB_CACHE_KEY = 'teachany_hub_cache_v9'; // v9: 8699 builtin knowledge lessons for placeholder nodes
const HUB_CACHE_TTL = 15 * 60 * 1000; // 15 分钟
const HUB_RECENT_MOUNTED_KEY = 'teachany_recent_mounted_v1';
const HUB_RECENT_MOUNTED_TTL = 20 * 60 * 1000; // 20 分钟（覆盖 Pages/CVM 重建窗口）
const HUB_USER_LIKES_KEY = 'teachany_user_likes';         // 与 unified-loader.js 共用
const HUB_LIKE_COUNTS_KEY = 'teachany_like_counts_v1';    // 与 unified-loader.js 共用
const HUB_AUTHOR_KEY = 'teachany_author';                 // 与 submit.html / submissions.html 共用

const HUB_IS_LOCAL = (typeof location !== 'undefined')
  && /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

const HUB_IS_PAGES_OR_GH = (typeof location !== 'undefined')
  && (location.hostname.endsWith('github.io') || location.hostname.endsWith('pages.dev'));

// 心标真值：Cloudflare Pages Functions + KV（teachany-community）
//   GET  /api/like?ids=a,b,c    → { ok, likes: { id: n } }
//   POST /api/like {course_id}  → { ok, liked, likes }
const HUB_LIKE_API = HUB_IS_PAGES_OR_GH
  ? 'https://teachany-community.pages.dev/api/like'
  : (typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && !HUB_IS_LOCAL)
    ? `${location.origin}/api/like`
    : 'https://www.teachany.cn/api/like';

const HUB_LIKE_API_FALLBACK = 'https://teachany-community.pages.dev/api/like';

// 外链挂载接口：主站优先走同源 /api/submit-link（避开国内 *.pages.dev 阻断），失败自动回退社区域名
const HUB_SUBMIT_APIS = (typeof location !== 'undefined' && /^https?:$/.test(location.protocol) && !HUB_IS_LOCAL && !location.hostname.endsWith('github.io'))
  ? [`${location.origin}/api/submit-link`, 'https://teachany-community.pages.dev/api/submit-link']
  : ['https://teachany-community.pages.dev/api/submit-link', 'https://www.teachany.cn/api/submit-link'];

const HUB_SUBMIT_PAGE_BASE = 'https://teachany-community.pages.dev/submit';
const HUB_LIKE_BATCH = 200; // 与后端 MAX_IDS_PER_QUERY 对齐
const HUB_LIKE_TIMEOUT = 4000;
const HUB_LESSON_INDEX_TIMEOUT = 3500;
const HUB_STYLE_ID = 'ta-hub-ui-styles';

function hubEscapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function hubSafeExternalUrl(url) {
  const u = String(url || '').trim();
  return /^https?:\/\//i.test(u) ? u : '';
}

function resolveCoursewareUrl(path) {
  if (!path) return HUB_COURSEWARE_BASE_URL + '/';
  if (/^https?:\/\//i.test(path)) return path;
  return HUB_COURSEWARE_BASE_URL + '/' + String(path).replace(/^\/+/, '').replace(/\/$/, '') + '/index.html';
}

/* ─── 内部状态 ────────────────────────────────── */
let _registryCourses = [];  // { id, node_id, name, subject, grade, likes, source, url, ... }
let _communityCourses = []; // 同上
let _initialized = false;
let _initPromise = null;
let _delegatedBound = false;

// node_id → UnifiedCourse[] 的索引
const _nodeIndex = new Map();
// course_id → 最新 likes 数值（权威内存副本）
const _likeMap = new Map();
// node_id → {s, n, sub, c, g, d} 内置精讲课件索引（来自 data/lessons/index.json）
let _lessonMeta = null;

/* ─── 课件源类型 ──────────────────────────────── */
const SOURCE = {
  OFFICIAL: 'official',                 // registry.json status=official
  COMMUNITY_REG: 'community_registry',  // registry.json status=community
  COMMUNITY_SHARED: 'community_shared', // community/index.json
  USER: 'user',                         // localStorage 用户本地导入
  BUILTIN_LESSON: 'builtin_lesson',     // 占位节点的内置知识精讲课件（data/lessons/）
};

const SOURCE_PRIORITY = {
  [SOURCE.OFFICIAL]: 0,
  [SOURCE.COMMUNITY_REG]: 1,
  [SOURCE.COMMUNITY_SHARED]: 2,
  [SOURCE.USER]: 3,
  [SOURCE.BUILTIN_LESSON]: 4,
};

/* ─── 本地存储读写工具 ────────────────────────── */
function readStorageJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed != null ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeStorageJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function readRecentMounted() {
  const arr = readStorageJson(HUB_RECENT_MOUNTED_KEY, []);
  if (!Array.isArray(arr)) return [];
  const now = Date.now();
  const fresh = arr.filter(item => item && item.id && item.node_id && (now - (item._mountedAt || 0) < HUB_RECENT_MOUNTED_TTL));
  if (fresh.length !== arr.length) writeStorageJson(HUB_RECENT_MOUNTED_KEY, fresh);
  return fresh;
}

function saveRecentMounted(course) {
  const list = readRecentMounted().filter(item => item.id !== course.id && item.source_url !== course.source_url);
  list.unshift({ ...course, _mountedAt: Date.now() });
  writeStorageJson(HUB_RECENT_MOUNTED_KEY, list.slice(0, 50));
}

/* ─── 缓存 ────────────────────────────────────── */
function getHubCache() {
  try {
    const cached = localStorage.getItem(HUB_CACHE_KEY);
    if (!cached) return null;
    const { registry, community, timestamp } = JSON.parse(cached);
    if (Date.now() - timestamp > HUB_CACHE_TTL) {
      localStorage.removeItem(HUB_CACHE_KEY);
      return null;
    }
    if (!registry || !community) return null;
    return { registry, community };
  } catch {
    localStorage.removeItem(HUB_CACHE_KEY);
    return null;
  }
}

function setHubCache(registry, community) {
  try {
    localStorage.setItem(HUB_CACHE_KEY, JSON.stringify({
      registry, community, timestamp: Date.now()
    }));
  } catch {}
}

/* ─── JSON 加载 ───────────────────────────────── */
async function fetchJSON(url) {
  const resp = await fetch(url + '', { cache: 'default' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
  return resp.json();
}

/** 带超时的 JSON 加载：内置精讲索引失败不能拖垮图谱首屏 */
async function fetchJSONWithTimeout(url, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      fetchJSON(url),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('lesson-index timeout')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 内置精讲课件 ID：与 /api/like 的 course_id 正则对齐。
 * 个别历史 node_id 含中文（如 传染病的预防），用稳定短哈希兜底。
 */
function getBuiltinCourseId(nodeId) {
  const id = String(nodeId || '');
  if (/^[a-z0-9][a-z0-9_-]*$/i.test(id) && id.length <= 110) return `builtin-${id}`;
  let h1 = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    h1 ^= id.charCodeAt(i);
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  return `builtin-${h1.toString(16).padStart(8, '0')}`;
}

function builtinCourseFor(nodeId, meta) {
  const cid = getBuiltinCourseId(nodeId);
  return {
    id: cid,
    node_id: nodeId,
    name: `${meta.n || nodeId} · 知识精讲`,
    subject: meta.sub || '',
    grade: Number(meta.g) || 0,
    emoji: '📖',
    likes: getLikeCount(cid, 0),
    source: SOURCE.BUILTIN_LESSON,
    // 直接带上分片编号：精讲页可跳过 1.3MB 的 index.json，只拉一个分片（大陆链路更稳）
    url: `./node-lesson.html?node=${encodeURIComponent(nodeId)}&s=${meta.s || ""}`,
    path: '',
    has_tts: false,
    has_video: false,
    author: 'TeachAny 知识层',
    description: '中文精讲 · 课标锚点 · 诊断练习 · 易错点 · 学习路径',
    download_url: '',
    hosting: '',
    source_url: '',
    is_external: false,
    is_builtin: true,
  };
}

/* ─── 共享 UI 样式注入 ────────────────────────── */
function injectHubStyles() {
  if (typeof document === 'undefined' || document.getElementById(HUB_STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = HUB_STYLE_ID;
  style.textContent = [
    /* 节点内课件列表与 💗 评分按钮 */
    '.ta-hub-sec{margin-top:10px;}',
    '.ta-hub-sec-head{display:flex;align-items:center;justify-content:space-between;gap:6px;font-size:12px;font-weight:600;color:#94a3b8;margin-bottom:5px;}',
    '.ta-hub-sec-head.is-user{margin-top:10px;padding-top:8px;border-top:1px dashed rgba(148,163,184,0.28);color:#7dd3fc;}',
    '.ta-hub-list{display:flex;flex-direction:column;gap:4px;max-height:190px;overflow-y:auto;}',
    '.ta-hub-row{display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:7px;background:rgba(148,163,184,0.08);border:1px solid transparent;transition:all .16s;pointer-events:auto;}',
    '.ta-hub-row:hover{background:rgba(59,130,246,0.14);border-color:rgba(59,130,246,0.32);}',
    '.ta-hub-row.is-external{background:rgba(14,165,233,0.07);border:1px dashed rgba(56,189,248,0.32);}',
    '.ta-hub-row.is-external:hover{background:rgba(14,165,233,0.15);border-color:rgba(56,189,248,0.58);}',
    '.ta-hub-row-link{flex:1;min-width:0;display:flex;align-items:center;gap:6px;color:inherit;text-decoration:none;font-size:12.5px;line-height:1.4;}',
    '.ta-hub-row-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.ta-hub-row-author{font-size:11px;color:#94a3b8;white-space:nowrap;max-width:78px;overflow:hidden;text-overflow:ellipsis;}',
    '.ta-hub-row-ext{font-size:11px;color:#7dd3fc;flex-shrink:0;}',
    '.ta-hub-crown{font-size:11px;color:#f59e0b;flex-shrink:0;}',
    /* 💗 评分按钮 */
    '.ta-hub-like-btn{flex-shrink:0;display:inline-flex;align-items:center;gap:3px;padding:2px 8px;border-radius:999px;border:1px solid rgba(244,114,182,0.32);background:rgba(244,114,182,0.09);color:#f9a8d4;font-size:11.5px;font-weight:600;cursor:pointer;line-height:1.45;transition:transform .14s,background .16s,border-color .16s,color .16s;pointer-events:auto;font-family:inherit;}',
    '.ta-hub-like-btn:hover{background:rgba(244,114,182,0.2);border-color:rgba(244,114,182,0.65);color:#fdf2f8;transform:scale(1.05);}',
    '.ta-hub-like-btn:active{transform:scale(0.95);}',
    '.ta-hub-like-btn.is-liked{background:rgba(236,72,153,0.24);border-color:rgba(236,72,153,0.75);color:#fff;box-shadow:0 0 8px rgba(236,72,153,0.25);}',
    '.ta-hub-like-btn.is-bump{animation:taHubHeartBump .35s ease;}',
    '@keyframes taHubHeartBump{0%{transform:scale(1)}45%{transform:scale(1.22)}100%{transform:scale(1)}}',
    '.ta-hub-like-heart{font-size:12px;line-height:1;}',
    '.ta-hub-like-count{font-variant-numeric:tabular-nums;}',
    /* 亮色主题适配（如 path.html） */
    '.ta-hub-light .ta-hub-sec-head{color:#475569;}',
    '.ta-hub-light .ta-hub-sec-head.is-user{color:#0369a1;border-top-color:rgba(14,165,233,0.28);}',
    '.ta-hub-light .ta-hub-row{background:#f8fafc;border-color:#e2e8f0;color:#0f172a;}',
    '.ta-hub-light .ta-hub-row:hover{background:#eff6ff;border-color:#93c5fd;}',
    '.ta-hub-light .ta-hub-row.is-external{background:#f0f9ff;border-color:#7dd3fc;}',
    '.ta-hub-light .ta-hub-row.is-external:hover{background:#e0f2fe;border-color:#0284c7;}',
    '.ta-hub-light .ta-hub-row-author{color:#64748b;}',
    '.ta-hub-light .ta-hub-row-ext{color:#0284c7;}',
    '.ta-hub-light .ta-hub-like-btn{background:#fdf2f8;border-color:#fbcfe8;color:#be185d;}',
    '.ta-hub-light .ta-hub-like-btn:hover{background:#fce7f3;border-color:#f472b6;color:#9d174d;}',
    '.ta-hub-light .ta-hub-like-btn.is-liked{background:#ec4899;border-color:#db2777;color:#fff;}',
    /* 挂载自制课件按钮 */
    '.ta-mount-link-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;width:100%;margin-top:8px;padding:8px 12px;border-radius:8px;border:1px dashed rgba(56,189,248,0.55);background:rgba(14,165,233,0.12);color:#7dd3fc;font-size:12.5px;font-weight:600;cursor:pointer;transition:all .16s;pointer-events:auto;font-family:inherit;text-decoration:none;}',
    '.ta-mount-link-btn:hover{background:rgba(14,165,233,0.24);border-color:#38bdf8;color:#e0f2fe;}',
    '.ta-hub-light .ta-mount-link-btn{background:#f0f9ff;border-color:#38bdf8;color:#0369a1;}',
    '.ta-hub-light .ta-mount-link-btn:hover{background:#e0f2fe;color:#0c4a6e;}',
    '.ta-hub-empty-user{font-size:11.5px;color:#94a3b8;padding:4px 2px 2px;}',
    /* 页内上传链接挂载弹窗 */
    '.ta-mount-backdrop{position:fixed;inset:0;z-index:99990;background:rgba(2,6,23,0.72);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;padding:16px;}',
    '.ta-mount-dialog{width:100%;max-width:480px;background:#0f172a;color:#f8fafc;border:1px solid rgba(148,163,184,0.26);border-radius:16px;padding:22px 22px 18px;box-shadow:0 24px 64px rgba(0,0,0,0.55);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;line-height:1.55;}',
    '.ta-mount-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:12px;}',
    '.ta-mount-head h3{margin:0;font-size:17px;font-weight:800;color:#f8fafc;}',
    '.ta-mount-close{border:0;background:rgba(148,163,184,0.16);color:#cbd5e1;width:28px;height:28px;border-radius:8px;cursor:pointer;font-size:16px;line-height:1;}',
    '.ta-mount-close:hover{background:rgba(248,113,113,0.25);color:#fff;}',
    '.ta-mount-node-pill{background:rgba(56,189,248,0.12);border:1px solid rgba(56,189,248,0.35);border-radius:10px;padding:9px 12px;font-size:12.5px;color:#bae6fd;margin-bottom:14px;}',
    '.ta-mount-node-pill code{background:rgba(15,23,42,0.65);padding:1px 6px;border-radius:4px;font-size:11.5px;color:#7dd3fc;}',
    '.ta-mount-field{margin-bottom:12px;}',
    '.ta-mount-field label{display:block;font-size:12.5px;font-weight:600;color:#e2e8f0;margin-bottom:5px;}',
    '.ta-mount-field label span{font-weight:400;color:#94a3b8;font-size:11.5px;}',
    '.ta-mount-field input,.ta-mount-field textarea{width:100%;box-sizing:border-box;background:#1e293b;border:1px solid rgba(148,163,184,0.25);color:#f8fafc;border-radius:9px;padding:9px 12px;font-size:13.5px;font-family:inherit;outline:none;}',
    '.ta-mount-field input:focus,.ta-mount-field textarea:focus{border-color:#38bdf8;box-shadow:0 0 0 2px rgba(56,189,248,0.18);}',
    '.ta-mount-hint{font-size:11.5px;color:#94a3b8;margin-top:4px;}',
    '.ta-mount-submit{width:100%;border:0;border-radius:10px;padding:11px 16px;font-size:14px;font-weight:700;color:#fff;cursor:pointer;background:linear-gradient(135deg,#0ea5e9,#6366f1);transition:opacity .15s;}',
    '.ta-mount-submit:hover:not(:disabled){opacity:.93;}',
    '.ta-mount-submit:disabled{opacity:.6;cursor:wait;}',
    '.ta-mount-result{margin-top:12px;border-radius:10px;padding:10px 12px;font-size:12.5px;line-height:1.6;display:none;}',
    '.ta-mount-result.show{display:block;}',
    '.ta-mount-result.ok{background:rgba(16,185,129,0.14);border:1px solid rgba(16,185,129,0.4);color:#a7f3d0;}',
    '.ta-mount-result.err{background:rgba(239,68,68,0.14);border:1px solid rgba(239,68,68,0.4);color:#fecaca;}',
    '.ta-mount-foot{margin-top:10px;text-align:center;font-size:11.5px;color:#64748b;}',
    '.ta-mount-foot a{color:#7dd3fc;text-decoration:none;}',
    '.ta-mount-foot a:hover{text-decoration:underline;}',
  ].join('');
  document.head.appendChild(style);
}

/* ─── 全局事件委托（💗 评分 & 挂载按钮） ─────── */
function bindDelegatedHandlers() {
  if (_delegatedBound || typeof document === 'undefined') return;
  _delegatedBound = true;

  document.addEventListener('click', (e) => {
    const likeBtn = e.target && e.target.closest ? e.target.closest('[data-ta-hub-like]') : null;
    if (likeBtn) {
      e.preventDefault();
      e.stopPropagation();
      const cid = likeBtn.getAttribute('data-ta-hub-like') || likeBtn.getAttribute('data-course-id');
      if (cid) likeCourse(cid, likeBtn);
      return;
    }

    const mountBtn = e.target && e.target.closest ? e.target.closest('[data-ta-mount-node]') : null;
    if (mountBtn) {
      e.preventDefault();
      e.stopPropagation();
      openMountLinkModal({
        nodeId: mountBtn.getAttribute('data-ta-mount-node') || '',
        nodeName: mountBtn.getAttribute('data-ta-mount-name') || '',
        subject: mountBtn.getAttribute('data-ta-mount-subject') || '',
        grade: mountBtn.getAttribute('data-ta-mount-grade') || '',
        treePath: mountBtn.getAttribute('data-ta-mount-tree-path') || '',
      });
    }
  });
}

/* ─── 初始化 ──────────────────────────────────── */
async function init() {
  injectHubStyles();
  bindDelegatedHandlers();
  if (_initialized) return;
  if (_initPromise) return _initPromise;

  _initPromise = _doInit();
  return _initPromise;
}

async function _doInit() {
  try {
    // 1. 尝试缓存
    const cached = getHubCache();
    let registryData, communityData;
    let lessonResult = null;

    if (cached) {
      registryData = cached.registry;
      communityData = cached.community;
      console.log('[CoursewareHub] ✅ 使用缓存数据');
      lessonResult = await Promise.allSettled([
        fetchJSONWithTimeout(HUB_LESSON_INDEX_URL, HUB_LESSON_INDEX_TIMEOUT),
      ]).then(r => r[0]);
    } else {
      // 2. 并行加载三个数据源（第三个为占位节点的内置精讲索引）
      const [regResult, comResult, lessonRes] = await Promise.allSettled([
        fetchJSON(HUB_REGISTRY_URL),
        fetchJSON(HUB_COMMUNITY_URL),
        fetchJSONWithTimeout(HUB_LESSON_INDEX_URL, HUB_LESSON_INDEX_TIMEOUT),
      ]);
      lessonResult = lessonRes;
      const regOk = regResult.status === 'fulfilled';
      const comOk = comResult.status === 'fulfilled';
      registryData = regOk ? regResult.value : { courses: [] };
      communityData = comOk ? comResult.value : { courses: [] };
      if (regOk && comOk && (registryData.courses || []).length > 0) {
        setHubCache(registryData, communityData);
        console.log('[CoursewareHub] ✅ 从服务器加载数据');
      } else {
        _initPromise = null;  // 允许下次进入页面时重试
        console.warn('[CoursewareHub] ⚠️ 数据源加载不完整，未写缓存，将自动重试：registry=' +
          regResult.status + ', community=' + comResult.status +
          ', registryCourses=' + ((registryData.courses || []).length));
      }
    }

    // 2.5 内置精讲课件索引（8699 个占位节点 → 每节点一份有实质内容的精讲页）
    if (lessonResult && lessonResult.status === 'fulfilled' && lessonResult.value && lessonResult.value.nodes) {
      _lessonMeta = lessonResult.value.nodes;
      console.log(`[CoursewareHub] ✅ 内置精讲课件索引: ${Object.keys(_lessonMeta).length} 个节点`);
    } else {
      console.warn('[CoursewareHub] ⚠️ 内置精讲索引未加载，占位节点保持原状');
    }

    // 3. 标准化 registry 课件
    _registryCourses = (registryData.courses || []).map(c => {
      const isExternal = c.hosting === 'external-link' || !!c.source_url;
      return {
        id: c.id,
        node_id: c.node_id || '',
        name: c.name || c.id,
        subject: c.subject || '',
        grade: c.grade || 0,
        emoji: c.emoji || (isExternal ? '🔗' : '📚'),
        likes: 0,
        source: c.status === 'official' ? SOURCE.OFFICIAL : SOURCE.COMMUNITY_REG,
        url: isExternal
          ? (c.source_url || c.download_url || '')
          : resolveCoursewareUrl(c.path || `community/${c.id}`),
        path: c.path || '',
        has_tts: c.has_tts || false,
        has_video: c.has_video || false,
        author: c.author || '',
        description: c.description_zh || c.description || '',
        download_url: c.download_url || '',
        hosting: c.hosting || '',
        source_url: c.source_url || '',
        is_external: isExternal,
      };
    });

    // 4. 标准化 community 课件
    _communityCourses = (communityData.courses || []).map(c => {
      const isExternal = c.hosting === 'external-link' || !!c.source_url;
      return {
        id: c.id,
        node_id: c.node_id || '',
        name: c.name || c.id,
        subject: c.subject || '',
        grade: c.grade || 0,
        emoji: isExternal ? '🔗' : '🌐',
        likes: c.likes || 0,
        source: SOURCE.COMMUNITY_SHARED,
        url: isExternal
          ? (c.source_url || c.download_url || '')
          : (c.download_url || resolveCoursewareUrl(c.path || `community/${c.id}`)),
        path: c.path || '',
        has_tts: false,
        has_video: false,
        author: c.author || '',
        description: c.description || '',
        download_url: c.download_url || '',
        hosting: c.hosting || '',
        source_url: c.source_url || '',
        is_external: isExternal,
      };
    });

    // 5. 合并本地计数副本与 community/index.json 初值
    const localCountCache = readStorageJson(HUB_LIKE_COUNTS_KEY, {});
    const communityLikesMap = new Map();
    _communityCourses.forEach(c => {
      if (c.id && c.likes > 0) communityLikesMap.set(c.id, c.likes);
    });
    [..._registryCourses, ..._communityCourses].forEach(c => {
      if (!c.id) return;
      const base = Math.max(
        Number(c.likes) || 0,
        Number(communityLikesMap.get(c.id)) || 0,
        Number(localCountCache[c.id]) || 0
      );
      c.likes = base;
      _likeMap.set(c.id, base);
    });

    // 6. 以服务端真实计数覆盖（本地开发不抢首屏；生产环境优先服务端真值）
    if (!HUB_IS_LOCAL) {
      const serverLikes = await fetchHubLikes(
        [..._registryCourses, ..._communityCourses].map(c => c.id)
      );
      if (serverLikes.size) {
        const mergedCache = { ...localCountCache };
        [..._registryCourses, ..._communityCourses].forEach(c => {
          if (c.id && serverLikes.has(c.id)) {
            const n = serverLikes.get(c.id);
            c.likes = n;
            _likeMap.set(c.id, n);
            mergedCache[c.id] = n;
          }
        });
        writeStorageJson(HUB_LIKE_COUNTS_KEY, mergedCache);
        console.log(`[CoursewareHub] ✅ 服务端点赞数已合并: ${serverLikes.size} 条`);
      } else {
        console.warn('[CoursewareHub] ⚠️ 服务端点赞数拉取失败，沿用本地与索引初值');
      }
    }

    // 7. 构建 node_id 索引（含内置精讲、近期挂载缓存与用户本地导入课件）
    _buildNodeIndex();

    _initialized = true;
    console.log(`[CoursewareHub] 索引完成: ${_nodeIndex.size} 个节点有课件, ` +
      `registry=${_registryCourses.length}, community=${_communityCourses.length}`);

  } catch (err) {
    console.error('[CoursewareHub] 初始化失败（未缓存，允许下次重试）:', err);
    _initPromise = null;
  }
}

/* ─── 心标真值（服务端读取与写入） ────────────── */
async function fetchHubLikes(courseIds) {
  const ids = [...new Set((courseIds || []).filter(Boolean))];
  const out = new Map();
  if (!ids.length) return out;

  const batches = [];
  for (let i = 0; i < ids.length; i += HUB_LIKE_BATCH) batches.push(ids.slice(i, i + HUB_LIKE_BATCH));

  const results = await Promise.all(batches.map(async (group) => {
    let timer;
    try {
      const r = await Promise.race([
        fetch(`${HUB_LIKE_API}?ids=${encodeURIComponent(group.join(','))}`, { cache: 'default' }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), HUB_LIKE_TIMEOUT); }),
      ]);
      if (!r || !r.ok) return null;
      const data = await r.json();
      return (data && data.likes) || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }));

  for (const likes of results) {
    if (!likes) continue;
    for (const [id, n] of Object.entries(likes)) out.set(id, Number(n) || 0);
  }
  return out;
}

async function postHubLike(courseId) {
  const endpoints = HUB_LIKE_API === HUB_LIKE_API_FALLBACK
    ? [HUB_LIKE_API]
    : [HUB_LIKE_API, HUB_LIKE_API_FALLBACK];

  for (const api of endpoints) {
    let timer;
    try {
      const r = await Promise.race([
        fetch(api, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ course_id: courseId }),
        }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), HUB_LIKE_TIMEOUT); }),
      ]);
      if (r && r.ok) return await r.json();
    } catch {
      // 尝试下一个端点
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function hasUserLiked(courseId) {
  if (!courseId) return false;
  return readStorageJson(HUB_USER_LIKES_KEY, {})[courseId] === true;
}

function getLikeCount(courseId, fallback) {
  if (!courseId) return Number(fallback) || 0;
  if (_likeMap.has(courseId)) return _likeMap.get(courseId);
  const cached = readStorageJson(HUB_LIKE_COUNTS_KEY, {});
  if (courseId in cached) return Number(cached[courseId]) || 0;
  return Number(fallback) || 0;
}

function _applyLikeValue(courseId, count) {
  const n = Math.max(0, Number(count) || 0);
  _likeMap.set(courseId, n);
  const counts = readStorageJson(HUB_LIKE_COUNTS_KEY, {});
  counts[courseId] = n;
  writeStorageJson(HUB_LIKE_COUNTS_KEY, counts);

  _registryCourses.forEach(c => { if (c.id === courseId) c.likes = n; });
  _communityCourses.forEach(c => { if (c.id === courseId) c.likes = n; });

  // 更新相关节点索引并重排（高 💗 排前）
  for (const courses of _nodeIndex.values()) {
    let touched = false;
    courses.forEach(c => {
      if (c.id === courseId) { c.likes = n; touched = true; }
    });
    if (touched) _sortNodeCourses(courses);
  }
  _paintLikeDom(courseId);
}

function _paintLikeDom(courseId) {
  if (typeof document === 'undefined') return;
  const liked = hasUserLiked(courseId);
  const n = String(getLikeCount(courseId));

  // Hub 渲染的 💗 按钮
  document.querySelectorAll(`[data-ta-hub-like="${CSS.escape ? CSS.escape(courseId) : courseId}"]`).forEach(btn => {
    btn.classList.toggle('is-liked', liked);
    btn.title = liked ? '已点 💗 评分' : '点 💗 为此课件评分';
    const cnt = btn.querySelector('.ta-hub-like-count');
    if (cnt) cnt.textContent = n;
  });

  // 同步画廊 .ta-like-btn
  document.querySelectorAll(`.ta-like-btn[data-like="${CSS.escape ? CSS.escape(courseId) : courseId}"]`).forEach(btn => {
    btn.classList.toggle('liked', liked);
    const icon = btn.querySelector('.like-icon');
    if (icon) icon.textContent = liked ? '💗' : '🤍';
    const cnt = btn.querySelector('.like-count');
    if (cnt) cnt.textContent = n;
  });
}

async function likeCourse(courseId, triggerBtn) {
  if (!courseId) return { ok: false };
  if (triggerBtn && triggerBtn.dataset.liking === '1') return { ok: false };

  if (hasUserLiked(courseId)) {
    _paintLikeDom(courseId);
    if (triggerBtn) {
      triggerBtn.classList.remove('is-bump');
      void triggerBtn.offsetWidth;
      triggerBtn.classList.add('is-bump');
    }
    return { ok: true, already: true, likes: getLikeCount(courseId) };
  }

  const userLikes = readStorageJson(HUB_USER_LIKES_KEY, {});
  const prevCount = getLikeCount(courseId);
  userLikes[courseId] = true;
  writeStorageJson(HUB_USER_LIKES_KEY, userLikes);

  if (triggerBtn) {
    triggerBtn.dataset.liking = '1';
    triggerBtn.classList.remove('is-bump');
    void triggerBtn.offsetWidth;
    triggerBtn.classList.add('is-bump');
  }

  // 乐观 +1
  _applyLikeValue(courseId, prevCount + 1);

  let finalCount = prevCount + 1;
  if (!HUB_IS_LOCAL) {
    const res = await postHubLike(courseId);
    if (res && typeof res.likes === 'number') {
      finalCount = res.likes;
      _applyLikeValue(courseId, finalCount);
    } else {
      // 生产环境未落库则回退，避免假计数
      userLikes[courseId] = false;
      writeStorageJson(HUB_USER_LIKES_KEY, userLikes);
      finalCount = prevCount;
      _applyLikeValue(courseId, prevCount);
      if (triggerBtn) delete triggerBtn.dataset.liking;
      return { ok: false, likes: prevCount };
    }
  }

  if (triggerBtn) delete triggerBtn.dataset.liking;

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('teachany:likes-updated', {
      detail: { courseId, likes: finalCount }
    }));
  }
  return { ok: true, liked: true, likes: finalCount };
}

/* ─── 构建索引 ────────────────────────────────── */
function _sortNodeCourses(courses) {
  courses.sort((a, b) => {
    if ((b.likes || 0) !== (a.likes || 0)) return (b.likes || 0) - (a.likes || 0);
    return (SOURCE_PRIORITY[a.source] || 9) - (SOURCE_PRIORITY[b.source] || 9);
  });
}

function _buildNodeIndex() {
  _nodeIndex.clear();

  // 合并所有课件（含刚挂载外链缓存，避免 3–6 分钟构建空窗）
  const recentMounted = readRecentMounted();
  const allCourses = [..._registryCourses, ..._communityCourses, ...recentMounted];

  // 去重：同一 id 只保留一个（优先保留 source 优先级高的）；外链按 source_url 也去重
  const seen = new Map(); // id → course
  const seenUrls = new Set();
  for (const c of allCourses) {
    if (!c.node_id) continue;
    if (c.is_external && c.source_url) {
      const urlKey = `${c.node_id}|${c.source_url}`;
      if (seenUrls.has(urlKey) && !seen.has(c.id)) continue;
      seenUrls.add(urlKey);
    }
    const existing = seen.get(c.id);
    if (!existing || (SOURCE_PRIORITY[c.source] || 9) < (SOURCE_PRIORITY[existing.source] || 9)) {
      seen.set(c.id, c);
    }
  }

  // 按 node_id 归类
  for (const c of seen.values()) {
    if (!c.node_id) continue;
    if (_likeMap.has(c.id)) c.likes = _likeMap.get(c.id);
    if (!_nodeIndex.has(c.node_id)) {
      _nodeIndex.set(c.node_id, []);
    }
    _nodeIndex.get(c.node_id).push(c);
  }

  // 内置知识精讲：为「status=placeholder / 无课件」的 8699 个节点补一份有实质内容的课件页，
  // 让知识图谱、学习路径、PBL 的节点详情不再只有「📝 待创建」骨架。
  // 幂等：重复 refreshIndex() 不会产生重复条目。
  if (_lessonMeta) {
    for (const [nid, meta] of Object.entries(_lessonMeta)) {
      const arr = _nodeIndex.get(nid);
      if (arr && arr.some(c => c.source === SOURCE.BUILTIN_LESSON)) continue;
      const course = builtinCourseFor(nid, meta);
      if (arr) arr.push(course);
      else _nodeIndex.set(nid, [course]);
    }
  }

  // 添加用户本地导入课件
  _addUserCoursesToIndex();

  // 排序：每个 node_id 下的课件按 likes 降序 + 源优先级
  for (const [, courses] of _nodeIndex) {
    _sortNodeCourses(courses);
  }
}

function _addUserCoursesToIndex() {
  if (!window.TeachAnyImporter) return;

  const userCourses = window.TeachAnyImporter.getUserCourses();
  for (const uc of userCourses) {
    const nodeId = uc.manifest?.node_id;
    if (!nodeId) continue;

    const userLikes = Math.max(
      window.TeachAnyImporter.getCourseLikes(uc.id) || 0,
      getLikeCount(uc.id, 0)
    );
    const unified = {
      id: uc.id,
      node_id: nodeId,
      name: uc.manifest?.name || '用户课件',
      subject: uc.manifest?.subject || '',
      grade: uc.manifest?.grade || 0,
      emoji: uc.manifest?.emoji || '📂',
      likes: userLikes,
      source: SOURCE.USER,
      url: window.TeachAnyImporter.getCourseLaunchUrl(uc),
      path: '',
      has_tts: false,
      has_video: false,
      author: uc.manifest?.author || 'user',
      download_url: '',
      is_external: false,
    };

    const nodeIds = [nodeId];
    if (window.TeachAnyImporter.NODE_ID_ALIASES) {
      const forward = window.TeachAnyImporter.NODE_ID_ALIASES[nodeId];
      if (forward) nodeIds.push(...forward);
      for (const [mId, tIds] of Object.entries(window.TeachAnyImporter.NODE_ID_ALIASES)) {
        if (tIds.includes(nodeId)) nodeIds.push(mId);
      }
    }

    for (const nid of new Set(nodeIds)) {
      if (!_nodeIndex.has(nid)) {
        _nodeIndex.set(nid, []);
      }
      const existing = _nodeIndex.get(nid);
      if (!existing.some(c => c.id === unified.id)) {
        existing.push(unified);
      }
    }
  }
}

/* ─── 新挂载课件立即生效（乐观落盘） ──────────── */
function registerMountedCourse(entry) {
  const safeUrl = hubSafeExternalUrl(entry.source_url || entry.url || '');
  const course = {
    id: entry.id || `user-${entry.node_id}-${Date.now().toString(16).slice(-6)}`,
    node_id: String(entry.node_id || '').trim(),
    name: String(entry.name || entry.id || '用户自制课件').trim(),
    subject: String(entry.subject || '').trim(),
    grade: Number(entry.grade) || 0,
    emoji: '🔗',
    likes: Number(entry.likes) || 0,
    source: SOURCE.COMMUNITY_REG,
    url: safeUrl,
    path: '',
    has_tts: false,
    has_video: false,
    author: String(entry.author || '匿名用户').trim(),
    description: String(entry.description || '').trim(),
    download_url: safeUrl,
    hosting: 'external-link',
    source_url: safeUrl,
    is_external: true,
  };
  saveRecentMounted(course);
  _likeMap.set(course.id, course.likes);
  _buildNodeIndex();

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('teachany:course-mounted', {
      detail: { course, nodeId: course.node_id }
    }));
  }
  return course;
}

/* ─── 统一渲染：💗 按钮 & 节点课件区 ──────────── */
function renderLikeButtonHtml(courseId, fallbackLikes) {
  injectHubStyles();
  bindDelegatedHandlers();
  const cid = String(courseId || '').trim();
  if (!cid) return '';
  const liked = hasUserLiked(cid);
  const count = getLikeCount(cid, fallbackLikes);
  return `<button type="button" class="ta-hub-like-btn${liked ? ' is-liked' : ''}" data-ta-hub-like="${hubEscapeHtml(cid)}" data-course-id="${hubEscapeHtml(cid)}" title="${liked ? '已点 💗 评分' : '点 💗 为此课件评分'}"><span class="ta-hub-like-heart">💗</span><span class="ta-hub-like-count">${count}</span></button>`;
}

function renderNodeCoursewareHtml(nodeId, opts) {
  injectHubStyles();
  bindDelegatedHandlers();
  opts = opts || {};
  const courses = getAllCoursesForNode(nodeId);
  const localCourses = courses.filter(c => !c.is_external);
  const userLinkCourses = courses.filter(c => c.is_external);
  const themeCls = opts.theme === 'light' ? ' ta-hub-light' : '';
  const sourceIcon = {
    official: '📋',
    community_registry: '🔖',
    community_shared: '🌐',
    user: '📂',
    builtin_lesson: '📖',
  };

  let html = `<div class="ta-hub-sec${themeCls}" data-ta-hub-node="${hubEscapeHtml(nodeId)}">`;

  if (localCourses.length > 0) {
    html += `<div class="ta-hub-sec-head"><span>📖 平台课件${localCourses.length > 1 ? '（按 💗 评分排序）' : ''}</span><span>${localCourses.length} 份</span></div>`;
    html += `<div class="ta-hub-list">`;
    localCourses.forEach((c, idx) => {
      const courseUrl = c.url || (c.path ? `./${c.path}/index.html` : '');
      if (!courseUrl) return;
      const icon = sourceIcon[c.source] || '📚';
      const crown = idx === 0 && localCourses.length > 1 ? '<span class="ta-hub-crown" title="当前最高评分">👑</span>' : '';
      const linkAttrs = typeof opts.courseLinkAttrsFn === 'function'
        ? opts.courseLinkAttrsFn(courseUrl)
        : `href="${hubEscapeHtml(courseUrl)}" target="_blank" rel="noopener noreferrer"`;
      html += `<div class="ta-hub-row">` +
        `<a class="ta-hub-row-link" ${linkAttrs}>` +
        `<span>${icon}</span>` +
        `<span class="ta-hub-row-title" title="${hubEscapeHtml(c.name || c.id)}">${hubEscapeHtml(c.name || c.id)}</span>` +
        `${crown}</a>` +
        `${renderLikeButtonHtml(c.id, c.likes)}` +
        `</div>`;
    });
    html += `</div>`;
  }

  if (userLinkCourses.length > 0) {
    html += `<div class="ta-hub-sec-head is-user"><span>🔗 用户自制课件${userLinkCourses.length > 1 ? '（按 💗 评分排序）' : ''}</span><span>${userLinkCourses.length} 份</span></div>`;
    html += `<div class="ta-hub-list">`;
    userLinkCourses.forEach((c, idx) => {
      const u = hubSafeExternalUrl(c.source_url || c.url || '');
      if (!u) return;
      const crown = idx === 0 && userLinkCourses.length > 1 ? '<span class="ta-hub-crown" title="当前最高评分">👑</span>' : '';
      const authorHtml = c.author ? `<span class="ta-hub-row-author" title="作者：${hubEscapeHtml(c.author)}">${hubEscapeHtml(c.author)}</span>` : '';
      const extAttrs = typeof opts.externalLinkAttrsFn === 'function'
        ? opts.externalLinkAttrsFn(u)
        : `href="${hubEscapeHtml(u)}" target="_blank" rel="noopener noreferrer nofollow"`;
      html += `<div class="ta-hub-row is-external">` +
        `<a class="ta-hub-row-link" ${extAttrs}>` +
        `<span>🔗</span>` +
        `<span class="ta-hub-row-title" title="${hubEscapeHtml(c.name || c.id)}">${hubEscapeHtml(c.name || c.id)}</span>` +
        `${authorHtml}${crown}<span class="ta-hub-row-ext">↗</span></a>` +
        `${renderLikeButtonHtml(c.id, c.likes)}` +
        `</div>`;
    });
    html += `</div>`;
  } else if (opts.showEmptyHint) {
    html += `<div class="ta-hub-empty-user">还没有用户挂载的自制课件，欢迎第一个贴链接挂载并接受 💗 评分！</div>`;
  }

  if (opts.showMountButton !== false && nodeId) {
    html += `<button type="button" class="ta-mount-link-btn"` +
      ` data-ta-mount-node="${hubEscapeHtml(nodeId)}"` +
      ` data-ta-mount-name="${hubEscapeHtml(opts.nodeName || '')}"` +
      ` data-ta-mount-subject="${hubEscapeHtml(opts.subject || '')}"` +
      ` data-ta-mount-grade="${hubEscapeHtml(opts.grade != null ? String(opts.grade) : '')}"` +
      ` data-ta-mount-tree-path="${hubEscapeHtml(opts.treePath || '')}"` +
      `>🔗 上传链接挂载自制课件</button>`;
  }

  html += `</div>`;
  return html;
}

/* ─── 页内上传链接挂载弹窗 ────────────────────── */
async function postSubmitLink(payload) {
  let lastErr = null;
  for (const api of HUB_SUBMIT_APIS) {
    try {
      const resp = await fetch(api, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const ct = resp.headers.get('content-type') || '';
      if (ct.includes('application/json')) {
        const data = await resp.json();
        // 404/502 可能是同源未配反代，继续尝试下一个端点
        if ((resp.status === 404 || resp.status === 502) && !data.code) {
          lastErr = new Error(`HTTP ${resp.status}`);
          continue;
        }
        return { resp, data };
      }
      lastErr = new Error(`HTTP ${resp.status}`);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('提交失败，请检查网络连接');
}

function openMountLinkModal(opts) {
  if (typeof document === 'undefined') return;
  injectHubStyles();
  bindDelegatedHandlers();
  opts = opts || {};

  const nodeId = String(opts.nodeId || '').trim();
  const nodeName = String(opts.nodeName || nodeId || '知识节点').trim();
  const subject = String(opts.subject || '').trim();
  const grade = opts.grade != null && opts.grade !== '' ? Number(opts.grade) : 0;
  const treePath = String(opts.treePath || '').trim();

  // 关闭已有弹窗
  const old = document.getElementById('taMountLinkModal');
  if (old) old.remove();

  const savedAuthor = (() => {
    try { return localStorage.getItem(HUB_AUTHOR_KEY) || ''; } catch { return ''; }
  })();

  const fallbackQs = new URLSearchParams();
  if (nodeId) fallbackQs.set('node_id', nodeId);
  if (nodeName) fallbackQs.set('name', nodeName);
  const fallbackSubmitUrl = `${HUB_SUBMIT_PAGE_BASE}?${fallbackQs.toString()}`;

  const backdrop = document.createElement('div');
  backdrop.id = 'taMountLinkModal';
  backdrop.className = 'ta-mount-backdrop';
  backdrop.innerHTML = `
    <div class="ta-mount-dialog" role="dialog" aria-modal="true" aria-labelledby="taMountTitle">
      <div class="ta-mount-head">
        <h3 id="taMountTitle">🔗 上传链接挂载自制课件</h3>
        <button type="button" class="ta-mount-close" id="taMountClose" aria-label="关闭">×</button>
      </div>
      <div class="ta-mount-node-pill">
        挂载目标节点：<b>${hubEscapeHtml(nodeName)}</b>${nodeId ? ` <code>${hubEscapeHtml(nodeId)}</code>` : ''}
      </div>
      <form id="taMountForm">
        <div class="ta-mount-field">
          <label for="taMountUrl">课件链接 * <span>（公开可访问的网址）</span></label>
          <input type="url" id="taMountUrl" required autocomplete="off" placeholder="https://...">
          <div class="ta-mount-hint">支持 WorkBuddy、腾讯文档、GitHub Pages 或任意公开托管链接；挂上后大家可直接打开并点 💗 评分。</div>
        </div>
        <div class="ta-mount-field">
          <label for="taMountName">课件名称 <span>（留空自动从页面标题读取）</span></label>
          <input type="text" id="taMountName" autocomplete="off" placeholder="例如：${hubEscapeHtml(nodeName)} · 互动实验">
        </div>
        <div class="ta-mount-field">
          <label for="taMountAuthor">你的名字 <span>（显示在课件旁）</span></label>
          <input type="text" id="taMountAuthor" autocomplete="off" value="${hubEscapeHtml(savedAuthor)}" placeholder="例如：王老师">
        </div>
        <div class="ta-mount-field">
          <label for="taMountDesc">一句话介绍 <span>（选填）</span></label>
          <textarea id="taMountDesc" rows="2" placeholder="这节课的亮点、适合年级或互动方式"></textarea>
        </div>
        <button type="submit" class="ta-mount-submit" id="taMountSubmitBtn">确认验证并挂载到此节点</button>
        <div class="ta-mount-result" id="taMountResult"></div>
      </form>
      <div class="ta-mount-foot">
        也可前往 <a href="${hubEscapeHtml(fallbackSubmitUrl)}" target="_blank" rel="noopener noreferrer">独立投稿页 ↗</a>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);

  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onEsc);
  };
  const onEsc = (ev) => { if (ev.key === 'Escape') close(); };
  document.addEventListener('keydown', onEsc);

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop) close();
  });
  backdrop.querySelector('#taMountClose').addEventListener('click', close);

  const urlInput = backdrop.querySelector('#taMountUrl');
  setTimeout(() => urlInput && urlInput.focus(), 30);

  const form = backdrop.querySelector('#taMountForm');
  const submitBtn = backdrop.querySelector('#taMountSubmitBtn');
  const resultBox = backdrop.querySelector('#taMountResult');

  const showRes = (kind, html) => {
    resultBox.className = `ta-mount-result show ${kind}`;
    resultBox.innerHTML = html;
  };

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const url = (urlInput.value || '').trim();
    if (!hubSafeExternalUrl(url)) {
      showRes('err', '<b>链接格式不正确</b><br>请填写以 <code>http://</code> 或 <code>https://</code> 开头的完整链接。');
      return;
    }

    const name = (backdrop.querySelector('#taMountName').value || '').trim();
    const author = (backdrop.querySelector('#taMountAuthor').value || '').trim();
    const description = (backdrop.querySelector('#taMountDesc').value || '').trim();
    if (author) {
      try { localStorage.setItem(HUB_AUTHOR_KEY, author); } catch {}
    }

    const payload = { url };
    if (nodeId) payload.node_id = nodeId;
    if (name) payload.name = name;
    if (author) payload.author = author;
    if (description) payload.description = description;
    if (subject) payload.subject = subject;
    if (grade > 0) payload.grade = grade;
    if (treePath) payload.tree_path = treePath;

    submitBtn.disabled = true;
    submitBtn.textContent = '正在验证链接并挂载到知识节点…';
    resultBox.className = 'ta-mount-result';

    try {
      const { resp, data } = await postSubmitLink(payload);
      if (resp.ok && data && data.ok) {
        const mounted = registerMountedCourse({
          id: data.course_id,
          node_id: data.node_id || nodeId,
          name: data.name || name || nodeName,
          subject: data.subject || subject,
          grade: data.grade || grade,
          author: author || '匿名用户',
          description,
          source_url: url,
          likes: 0,
        });
        showRes(
          'ok',
          `<b>已成功挂载到「${hubEscapeHtml(nodeName)}」✓</b><br>` +
          `你的自制课件已立刻出现在当前知识节点列表中，其他用户约 3–6 分钟后也能看到并点 💗 评分。`
        );
        if (typeof opts.onMounted === 'function') {
          try { opts.onMounted(mounted); } catch {}
        }
        form.reset();
        if (author) backdrop.querySelector('#taMountAuthor').value = author;
      } else if (data && data.code === 'DUPLICATE') {
        showRes('ok', `<b>这条链接已经挂载过了</b><br>课件编号：<code>${hubEscapeHtml(data.course_id || '')}</code>，无需重复提交。`);
      } else {
        showRes(
          'err',
          `<b>挂载未成功</b><br>${hubEscapeHtml((data && data.message) || '请检查链接是否可公开访问后重试')}` +
          (data && data.link_status ? `<div class="ta-mount-hint">目标链接返回状态码：${hubEscapeHtml(data.link_status)}</div>` : '')
        );
      }
    } catch (err) {
      showRes('err', `<b>网络异常</b><br>${hubEscapeHtml(err && err.message ? err.message : '请稍后重试，或点击下方独立投稿页提交')}`);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '确认验证并挂载到此节点';
    }
  });
}

/* ─── 公共 API ────────────────────────────────── */

function getAllCoursesForNode(nodeId) {
  if (!nodeId) return [];
  return _nodeIndex.get(nodeId) || [];
}

function getBestCourseForNode(nodeId) {
  const courses = getAllCoursesForNode(nodeId);
  return courses.length > 0 ? courses[0] : null;
}

function getNodeCourseCount(nodeId) {
  return getAllCoursesForNode(nodeId).length;
}

function hasAnyCourseware(nodeId) {
  return getNodeCourseCount(nodeId) > 0;
}

function getResolvableTreeCourses(courses) {
  if (!Array.isArray(courses) || !courses.length) return [];
  const out = [];
  const seen = new Set();
  courses.forEach((courseId) => {
    const id = typeof courseId === 'string' ? courseId.trim() : '';
    if (!id || seen.has(id)) return;
    const hit = getCourseById(id);
    if (hit) {
      seen.add(id);
      out.push(hit);
    }
  });
  return out;
}

function hasResolvableTreeCourses(courses) {
  return getResolvableTreeCourses(courses).length > 0;
}

function refreshIndex() {
  _buildNodeIndex();
}

function getAllCoveredNodeIds() {
  return Array.from(_nodeIndex.keys());
}

function getStats() {
  let totalCourses = 0;
  let nodesWithMultiple = 0;
  for (const [, courses] of _nodeIndex) {
    totalCourses += courses.length;
    if (courses.length > 1) nodesWithMultiple++;
  }
  return {
    coveredNodes: _nodeIndex.size,
    totalCourses,
    nodesWithMultiple,
    registryCourses: _registryCourses.length,
    communityCourses: _communityCourses.length,
  };
}

function getCourseById(courseId) {
  if (!courseId) return null;
  let hit = _registryCourses.find(c => c.id === courseId);
  if (hit) return hit;
  hit = _communityCourses.find(c => c.id === courseId);
  if (hit) return hit;
  for (const arr of _nodeIndex.values()) {
    hit = arr.find(c => c.id === courseId);
    if (hit) return hit;
  }
  return null;
}

function searchByKeyword(keyword, limit) {
  if (!keyword || typeof keyword !== 'string') return [];
  limit = limit || 5;
  const kw = keyword.toLowerCase().replace(/[·\s]+/g, '');
  const results = [];
  const seen = new Set();
  for (const c of [..._registryCourses, ..._communityCourses]) {
    if (seen.has(c.id)) continue;
    const name = ((c.name || '') + (c.name_en || '') + (c.id || '')).toLowerCase().replace(/[·\s]+/g, '');
    if (name.includes(kw) || kw.includes(name.slice(0, Math.max(4, kw.length)))) {
      seen.add(c.id);
      results.push(c);
      if (results.length >= limit) break;
    }
  }
  return results;
}

window.TeachAnyHub = {
  init,
  getAllCoursesForNode,
  getBestCourseForNode,
  getNodeCourseCount,
  hasAnyCourseware,
  getResolvableTreeCourses,
  hasResolvableTreeCourses,
  getCourseById,
  searchByKeyword,
  refreshIndex,
  getAllCoveredNodeIds,
  getStats,
  // v2.0: 全站统一 💗 评分与节点外链挂载 API
  likeCourse,
  hasUserLiked,
  getLikeCount,
  renderLikeButtonHtml,
  renderNodeCoursewareHtml,
  openMountLinkModal,
  registerMountedCourse,
  getBuiltinCourseId,
  SOURCE,
};

// 异步加载本脚本时通知页面补挂 💗 评分按钮（node-lesson.html 不依赖 Hub 即可渲染）
if (typeof window !== "undefined" && typeof window.dispatchEvent === "function" && typeof CustomEvent !== "undefined") {
  window.dispatchEvent(new CustomEvent("teachany:hub-ready"));
}
