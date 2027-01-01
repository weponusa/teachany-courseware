/**
 * TeachAny 统一课件加载器 v3.5
 *
 * 功能：
 * 1. 从 registry.json 读取所有课件（官方+社区）
 * 2. 加载 other/user-generated.json 知识图谱，按图谱归属分组
 * 3. 统一渲染到 Gallery，按 official/community/other 三组
 * 4. 支持筛选、搜索、点赞功能
 * 5. 本地缓存（localStorage + 过期机制）
 *
 * v3.5 新增：
 * - 加载 data/trees/other/user-generated.json 知识图谱
 * - 按图谱课程ID将课件从 community 移入 other 组
 * - "其他知识"区域显示所有图谱内的课件（不再依赖 status=course）
 */

// ── 启动时立即清除所有 teachany 注册表缓存 ──
// 这段代码必须在最前面执行，确保不管旧版 JS 怎么缓存，新版一定能清干净
(function _purgeAllRegistryCache() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('teachany_registry')) keys.push(k);
    }
    keys.forEach(k => {
      localStorage.removeItem(k);
      console.log('[TeachAny v3.4] 清除注册表缓存:', k);
    });
  } catch(e) { /* ignore */ }
})();

/* ─── 常量 ───────────────────────────────────── */
const SITE_BASE_PATH = location.hostname.endsWith('github.io') ? '/teachany-courseware' : '';
const SITE_BASE_URL = location.origin + SITE_BASE_PATH;
const REGISTRY_URL = SITE_BASE_URL + '/registry.json';
const COMMUNITY_INDEX_URL = SITE_BASE_URL + '/community/index.json';
const COURSEWARE_BASE_URL = SITE_BASE_URL; // 课件实体跟随当前站点域名，兼容 Cloudflare Pages / GitHub Pages
const SELF_BASE_URL = SITE_BASE_URL;       // hero fallback 跟随当前站点域名
const CACHE_KEY = 'teachany_registry_v3_22'; // v3.22: external-link 💗 rating + all 43 mounted

/** 批量/官方作者 — 非用户共创 */
const BATCH_AUTHORS = new Set(['teachany', 'weponusa', 'learning-path', '']);

function isUserCreatedCourse(course) {
  if (!course || course.status === 'official') return false;
  const author = String(course.author || '').trim();
  if (!author) return false;
  if (BATCH_AUTHORS.has(author.toLowerCase())) return false;
  if (author === 'TeachAny') return false;
  return true;
}

function courseSortTime(course) {
  const t = course.approved_at || course.updated || course.created || '';
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : 0;
}

function sortCoursesForGallery(courses, preferUserFirst) {
  return courses.slice().sort((a, b) => {
    if (preferUserFirst) {
      const au = isUserCreatedCourse(a) ? 1 : 0;
      const bu = isUserCreatedCourse(b) ? 1 : 0;
      if (bu !== au) return bu - au;
    }
    return courseSortTime(b) - courseSortTime(a);
  });
}

function normalizeCoursewareUrl(url) {
  if (!url) return '';
  let value = String(url).trim();
  value = value.replace(/^https:\/\/weponusa\.github\.io\/teachany-courseware\/?/i, COURSEWARE_BASE_URL + '/');
  value = value.replace(/\/index\.html([?#].*)?$/i, '/$1');
  return value;
}

function resolveCoursewareUrl(path) {
  if (!path) return COURSEWARE_BASE_URL + '/';
  if (/^https?:\/\//i.test(path)) return normalizeCoursewareUrl(path);
  return COURSEWARE_BASE_URL + '/' + String(path).replace(/^\/+/, '');
}

// hero 图优先从 teachany（新仓库）读取，fallback courseware
function resolveHeroUrl(course, heroImage) {
  if (!heroImage) return '';
  if (heroImage.startsWith('cdn:')) return heroImage.slice(4);
  if (/^(https?:|data:)/i.test(heroImage)) return heroImage;
  if (course && course.path) {
    const rel = course.path.replace(/\/$/, '') + '/' + heroImage;
    // 优先尝试 teachany（新仓库，放有 SVG）
    return SELF_BASE_URL + '/' + rel.replace(/^\/+/, '');
  }
  return SELF_BASE_URL + '/' + heroImage.replace(/^\/+/, '');
}

// Hero 图兜底：发布构建会剔除「页面未引用、但存在同名 webp」的原始 png，
// 而 registry 里约 735 条 hero_image 仍指向 .png。主 URL 直接改用同名 .webp，
// 加载失败时再双向试一次（webp ↔ png），仍失败才退回 emoji 占位。
function preferHeroWebp(field) {
  if (!field || /^(https?:|data:|cdn:)/i.test(field)) return field;
  return field.replace(/\.png(\?.*)?$/i, '.webp$1');
}

// 卡片封面只需 160px 高，用 400px/q60 缩略图（*-hero.thumb.webp，均值 ~13KB）
// 代替 100–270KB 的原 hero，国内链路下首排 12 张从 1.5–3MB 降到 ~160KB。
// 课件内页仍引用原图，这里只影响 Gallery 卡片。
function preferHeroThumb(field) {
  if (!field || /^(https?:|data:|cdn:)/i.test(field)) return field;
  return field.replace(/\.(png|webp)(\?.*)?$/i, '.thumb.webp$2');
}

// 多级兜底：缩略图 -> 全尺寸 webp -> 原始 png -> webp -> emoji 占位
// 用 heroStep 计数，任何一级都只前进不回头，避免 onerror 死循环。
window._taHeroFallback = function (img) {
  if (!img) return;
  var src = img.getAttribute('src') || '';
  var step = Number(img.dataset.heroStep || '0');
  if (step === 0 && /\.thumb\.webp(\?|$)/i.test(src)) {
    img.dataset.heroStep = '1';
    img.src = src.replace(/\.thumb\.webp(\?.*)?$/i, '.webp$1');
    return;
  }
  if (step === 1 && /\.webp(\?|$)/i.test(src)) {
    img.dataset.heroStep = '2';
    img.src = src.replace(/\.webp(\?.*)?$/i, '.png$1');
    return;
  }
  if (step === 2 && /\.png(\?|$)/i.test(src)) {
    img.dataset.heroStep = '3';
    img.src = src.replace(/\.png(\?.*)?$/i, '.webp$1');
    return;
  }
  img.style.display = 'none';
  if (img.nextElementSibling) img.nextElementSibling.style.display = 'flex';
};

// 课件点击链接：统一直指 teachany-courseware 实体仓库，主仓库只做轻量入口/索引
function resolveCourseUrl(course) {
  if (course && course.url) return normalizeCoursewareUrl(course.url);
  if (course && course.download_url) return normalizeCoursewareUrl(course.download_url);
  if (course && course.path) {
    const path = course.path.replace(/\/$/, '') + '/';
    return COURSEWARE_BASE_URL + '/' + path.replace(/^\/+/, '');
  }
  return COURSEWARE_BASE_URL + '/';
}
const CACHE_TTL = 30 * 60 * 1000; // 30 分钟缓存
const LIKES_KEY = 'teachany_likes';                     // 旧版本地累加值，仅作首屏初值兼容
const LIKE_COUNT_CACHE_KEY = 'teachany_like_counts_v1'; // 服务端计数的本地副本

// 点赞后端：Cloudflare Pages Functions + KV（teachany-community）
//   GET  /api/like?ids=a,b,c    → { ok, likes: { id: n } }   卡片渲染取真值
//   POST /api/like {course_id}  → { ok, liked, likes }       同一 IP 对同一课件只算一次
// 主站已把 /api/ 反代到 CF Pages 动态层（见 docs/TENCENT-MIRROR.md）。
// 同源路径能避开国内直连 *.pages.dev 的 ERR_CONNECTION_RESET 与额外 TLS 握手；
// GitHub Pages / Pages 预览域没有反代，仍走备用域。
const LIKE_API = (location.hostname.endsWith('github.io') || location.hostname.endsWith('pages.dev'))
  ? 'https://teachany-community.pages.dev/api/like'
  : SITE_BASE_URL + '/api/like';
// 本地静态服务没有 /api/ 反代，直接跳过点赞真值请求，避免无意义的 404 噪音。
const IS_LOCAL_DEV = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
const LIKE_BATCH = 200;   // 与后端 MAX_IDS_PER_QUERY 对齐
const LIKE_FETCH_TIMEOUT = 2500;

/* ─── 辅助工具 ──────────────────────────────── */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function gradeToLevel(grade) {
  const g = parseInt(grade);
  if (g >= 1 && g <= 6) return 'elementary';
  if (g >= 7 && g <= 9) return 'middle';
  if (g >= 10 && g <= 12) return 'high';
  return 'other';
}

/* ─── 缓存管理 ──────────────────────────────── */
function getCachedRegistry() {
  try {
    const cached = localStorage.getItem(CACHE_KEY);
    if (!cached) return null;
    const { data, timestamp } = JSON.parse(cached);
    if (Date.now() - timestamp > CACHE_TTL) {
      localStorage.removeItem(CACHE_KEY);
      return null;
    }
    // 校验：缓存里必须有课件
    if (!data || !data.courses || data.courses.length === 0) {
      localStorage.removeItem(CACHE_KEY);
      return null;
    }
    return data;
  } catch {
    localStorage.removeItem(CACHE_KEY);
    return null;
  }
}

function setCachedRegistry(data) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({
      data,
      timestamp: Date.now()
    }));
  } catch {}
}

/* ─── 点赞系统 ──────────────────────────────── */
const USER_LIKES_KEY = 'teachany_user_likes'; // 用户点赞记录 {courseId: true/false}

function readUserLikes() {
  try {
    return JSON.parse(localStorage.getItem(USER_LIKES_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveUserLikes(userLikes) {
  try {
    localStorage.setItem(USER_LIKES_KEY, JSON.stringify(userLikes));
  } catch {}
}

function readLikes() {
  try {
    return JSON.parse(localStorage.getItem(LIKES_KEY) || '{}');
  } catch {
    return {};
  }
}

function saveLikes(likes) {
  try {
    localStorage.setItem(LIKES_KEY, JSON.stringify(likes));
  } catch {}
}

/* 计数真值：内存 → 服务端本地副本 → 旧版累加值（仅首次兼容） */
let _likeCounts = null;

function readJSONSafe(key) {
  try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; }
}

function writeJSONSafe(key, obj) {
  try { localStorage.setItem(key, JSON.stringify(obj)); } catch {}
}

function loadCountCache() {
  if (_likeCounts) return _likeCounts;
  _likeCounts = { ...readLikes(), ...readJSONSafe(LIKE_COUNT_CACHE_KEY) };
  return _likeCounts;
}

function saveCountCache() {
  writeJSONSafe(LIKE_COUNT_CACHE_KEY, _likeCounts || {});
}

function getLikeCount(courseId) {
  return loadCountCache()[courseId] || 0;
}

function hasUserLiked(courseId) {
  return readUserLikes()[courseId] === true;
}

function setLikeCountValue(courseId, n) {
  loadCountCache()[courseId] = Math.max(0, Number(n) || 0);
  saveCountCache();
  paintLikeCount(courseId);
}

/** 把某个 courseId 的计数同步到页面上所有同 id 的按钮 */
function paintLikeCount(courseId) {
  const n = String(getLikeCount(courseId));
  document.querySelectorAll(`.ta-like-btn[data-like="${courseId}"] .like-count`)
    .forEach(el => { el.textContent = n; });
}

/** 全量刷新一遍计数 DOM（批量拉回真值后用，只遍历一次） */
function refreshAllLikeCounts() {
  document.querySelectorAll('.ta-like-btn[data-like]').forEach(btn => {
    const el = btn.querySelector('.like-count');
    if (el) el.textContent = String(getLikeCount(btn.dataset.like));
  });
}

function paintLikeButton(button, courseId) {
  const liked = hasUserLiked(courseId);
  button.classList.toggle('liked', liked);
  const icon = button.querySelector('.like-icon');
  if (icon) icon.textContent = liked ? '💗' : '🤍';
  const count = button.querySelector('.like-count');
  if (count) count.textContent = String(getLikeCount(courseId));
  button.title = liked ? '已点 💗 评分' : '点 💗 为此课件评分';
}

/**
 * 批量从服务端拉真实计数。
 * 失败一律静默——页面照常显示本地副本，不让点赞后端拖累画廊渲染。
 */
async function primeLikeCounts(courseIds) {
  if (IS_LOCAL_DEV) return;
  const ids = [...new Set((courseIds || []).filter(Boolean))];
  if (!ids.length) return;
  loadCountCache();

  const batches = [];
  for (let i = 0; i < ids.length; i += LIKE_BATCH) batches.push(ids.slice(i, i + LIKE_BATCH));

  const results = await Promise.all(batches.map(async (group) => {
    let timer;
    try {
      const r = await Promise.race([
        fetch(`${LIKE_API}?ids=${encodeURIComponent(group.join(','))}`, { cache: 'default' }),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), LIKE_FETCH_TIMEOUT); }),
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

  let changed = false;
  for (const likes of results) {
    if (!likes) continue;
    for (const [id, n] of Object.entries(likes)) {
      const v = Number(n) || 0;
      if (_likeCounts[id] !== v) { _likeCounts[id] = v; changed = true; }
    }
  }
  if (changed) { saveCountCache(); refreshAllLikeCounts(); }
}

/** 写一次点赞。成功返回后端 JSON，失败返回 null */
async function postLike(courseId) {
  if (IS_LOCAL_DEV) return null;
  let timer;
  try {
    const r = await Promise.race([
      fetch(LIKE_API, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ course_id: courseId }),
      }),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), LIKE_FETCH_TIMEOUT); }),
    ]);
    if (!r || !r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

window._toggleLike = async function(button) {
  const courseId = button.dataset.like;
  if (!courseId || button.dataset.liking === '1') return;

  // 点过就不重复计。后端也按 IP 去重，这里只是省一次往返
  if (hasUserLiked(courseId)) {
    paintLikeButton(button, courseId);
    return;
  }

  const userLikes = readUserLikes();
  userLikes[courseId] = true;
  saveUserLikes(userLikes);
  button.dataset.liking = '1';

  // 乐观更新：先点亮 +1，等后端回包再以真值校准
  loadCountCache()[courseId] = getLikeCount(courseId) + 1;
  saveCountCache();
  paintLikeButton(button, courseId);

  if (!IS_LOCAL_DEV) {
    const res = await postLike(courseId);
    if (res && typeof res.likes === 'number') {
      setLikeCountValue(courseId, res.likes);
    } else {
      // 后端没落库：回退，避免显示一个不存在的数字
      userLikes[courseId] = false;
      saveUserLikes(userLikes);
      setLikeCountValue(courseId, Math.max(getLikeCount(courseId) - 1, 0));
    }
  }
  paintLikeButton(button, courseId);
  delete button.dataset.liking;
};

/* ─── 加载注册表 ─────────────────────────────── */
let _registryPromise = null;
function loadRegistryOnce() {
  if (!_registryPromise) _registryPromise = loadRegistry();
  return _registryPromise;
}

async function loadRegistry() {
  // 1. 尝试缓存
  const cached = getCachedRegistry();
  if (cached) {
    console.log('[TeachAny] 使用缓存的注册表:', cached.courses.length, '个课件');
    return cached;
  }

  async function fetchOptionalJson(url, timeoutMs = 30000, attempts = 2) {
    // 链路抖动时单次请求很容易被截断（截断的 JSON 会 parse 失败），
    // 重试 1 次并带退避，避免一次抖动就让 Gallery 空白。
    let lastErr = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
        const response = await fetch(url, { cache: 'default', signal: controller.signal });
        clearTimeout(timer);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response.json();
      } catch (e) {
        lastErr = e;
        if (attempt < attempts - 1) await new Promise((r) => setTimeout(r, 800));
      }
    }
    console.warn('[TeachAny] 数据源加载失败（已重试）:', url, (lastErr && (lastErr.message || String(lastErr))) || 'unknown');
    return { courses: [] };
  }

  // 2. 从主站 registry + courseware community/index 合并加载
  console.log('[TeachAny] 从服务器加载 registry + courseware community index...');
  // registry.json 有 1.4MB，链路差时要 20s+；community/index.json 只有 570KB（压缩后 ~64KB）
  // 已包含全部课件，所以给 registry 更短的超时，避免它拖死整个画廊。
  const [registryData, communityData] = await Promise.all([
    fetchOptionalJson(REGISTRY_URL, 8000, 1),
    fetchOptionalJson(COMMUNITY_INDEX_URL, 20000, 2),
  ]);

  const byId = new Map();
  (registryData.courses || []).forEach(c => byId.set(c.id, c));
  (communityData.courses || []).forEach(c => {
    if (!c.id) return;
    const existing = byId.get(c.id);
    const merged = {
      ...existing,
      ...c,
      path: c.path || `community/${c.id}`,
      url: c.download_url || c.url || (existing || {}).url,
      has_tts: existing?.has_tts || c.has_tts || false,
      has_video: existing?.has_video || c.has_video || false,
    };
    // status 优先用 registry 中的，其次 community 默认
    merged.status = (existing && existing.status) ? existing.status : 'community';
    byId.set(c.id, merged);
  });

  const registry = { ...(registryData || {}), courses: Array.from(byId.values()) };
  console.log('[TeachAny] 加载成功:', registry.courses.length, '个课件');
  setCachedRegistry(registry);
  return registry;
}

/* ─── 渲染课件卡片 ───────────────────────────── */
function renderCourseCard(course) {
  const url = resolveCourseUrl(course);
  const level = gradeToLevel(course.grade);
  const isOfficial = course.status === 'official';
  const courseName = course.name || '';
  const courseNameEn = course.name_en || '';
  const courseDesc = course.description_zh || course.description || '';
  
  // 学科中文名映射
  const subjectNames = {
    'math': '数学',
    'physics': '物理',
    'chemistry': '化学',
    'biology': '生物',
    'geography': '地理',
    'history': '历史',
    'chinese': '语文',
    'english': '英语'
  };
  
  // 统一生成标签: 学科 + 年级
  const tags = [];
  
  // 1. 学科标签 (统一中文)
  if (course.subject) {
    const subjectCN = subjectNames[course.subject] || course.subject;
    tags.push(`<span class="tag tag-blue">${escapeHtml(subjectCN)}</span>`);
  }
  
  // 2. 年级标签 (统一中文格式)
  if (course.grade) {
    const grade = parseInt(course.grade);
    const gradeLabel = `${grade}年级`;
    tags.push(`<span class="tag tag-purple">${gradeLabel}</span>`);
  }
  
  // 3. 难度标签 (可选)
  if (course.difficulty) {
    // 边界保护：clamp 到 [1, 5]，防止异常数据触发 RangeError: Invalid count value
    const diff = Math.max(1, Math.min(5, parseInt(course.difficulty) || 1));
    const diffStars = '★'.repeat(diff) + '☆'.repeat(5 - diff);
    tags.push(`<span class="tag tag-yellow">${diffStars}</span>`);
  }

  // 附加功能标签
  const extraBadges = [];
  // 课标徽章（v5.32 新增：显示课件遵循的课程体系，中英双语）
  const curriculumLabels = {
    'cn-national':  { zh: '中国课标', en: 'CN National', flag: '🇨🇳' },
    'ib-dp':        { zh: 'IB DP', en: 'IB Diploma', flag: '🎓' },
    'cambridge-al': { zh: 'A-Level', en: 'Cambridge A-Level', flag: '🇬🇧' },
    'ap':           { zh: 'AP', en: 'Advanced Placement', flag: '🇺🇸' },
    'other':        { zh: '课标外', en: 'Outside Curriculum', flag: '🧩' },
  };
  const currKey = course.curriculum || 'cn-national';
  const currInfo = curriculumLabels[currKey];
  if (currInfo) {
    extraBadges.push(`<span class="tag tag-curriculum" title="${escapeHtml(currInfo.en)}">${currInfo.flag} ${escapeHtml(currInfo.zh)} · ${escapeHtml(currInfo.en)}</span>`);
  }
  if (course.has_tts) extraBadges.push('<span class="tag tag-green">🔊 TTS</span>');
  if (course.has_video) extraBadges.push('<span class="tag tag-cyan">🎬 Video</span>');
  if (course.has_en) extraBadges.push('<span class="tag tag-pink">🌐 EN</span>');
  if (isOfficial) extraBadges.push('<span class="tag tag-red">⭐ 官方</span>');
  if (isUserCreatedCourse(course)) {
    extraBadges.push('<span class="tag tag-user">👤 用户共创</span>');
  }
  // TeachAny 版本徽章（v5.27 新增：显示课件制作时使用的 TeachAny SKILL 版本）
  if (course.teachany_version) {
    extraBadges.push(`<span class="tag tag-teachany" title="制作时使用的 TeachAny 版本">⚡ TeachAny v${escapeHtml(course.teachany_version)}</span>`);
  }

  // Meta 信息
  const metaParts = [];
  if (course.duration) metaParts.push(`<span>⏱️ ${escapeHtml(course.duration)}</span>`);
  if (course.author && course.author !== 'weponusa') {
    metaParts.push(`<span>👤 ${escapeHtml(course.author)}</span>`);
  }

  // 点赞
  const likeCount = getLikeCount(course.id);
  const userLiked = hasUserLiked(course.id);
  const likedClass = userLiked ? 'liked' : '';
  const likeIcon = userLiked ? '💗' : '🤍';
  const likeHtml = `<button class="ta-like-btn ${likedClass}" data-like="${escapeHtml(course.id)}" onclick="event.preventDefault();event.stopPropagation();window._toggleLike(this)" title="${userLiked ? '已点 💗 评分' : '点 💗 为此课件评分'}">
    <span class="like-icon">${likeIcon}</span>
    <span class="like-count">${likeCount}</span>
  </button>`;

  // 导出按钮
  const exportBtn = window.TeachAnyExport 
    ? `<button class="ta-export-btn" onclick="event.preventDefault();event.stopPropagation();window.TeachAnyExport.exportCourseware({url:'${escapeHtml(url)}',courseName:'${escapeHtml(courseName)}',onProgress:(s,m)=>console.log(m)})" title="导出离线课件包">📦 导出</button>`
    : '';

  // Hero 图（从 hero_image 字段读取，支持 cdn: 前缀）
  let heroCover = '';
  if (course.hero_image) {
    const heroUrl = resolveHeroUrl(course, preferHeroThumb(course.hero_image));
    heroCover = `<img class="card-cover" src="${escapeHtml(heroUrl)}" alt="${escapeHtml(courseName)}" loading="lazy" onerror="window._taHeroFallback(this)">
      <div class="card-cover-emoji" style="display:none">${escapeHtml(course.emoji || '📚')}</div>`;
  } else {
    heroCover = `<div class="card-cover-emoji">${escapeHtml(course.emoji || '📚')}</div>`;
  }

  const userCreated = isUserCreatedCourse(course);
  const sourceType = isOfficial ? 'official' : (userCreated ? 'user' : 'batch');
  return `<a href="${escapeHtml(url)}" class="course-card" data-subject="${escapeHtml(course.subject)}" data-course-id="${escapeHtml(course.id)}" data-grade="${course.grade || ''}" data-level="${level}" data-status="${course.status || 'community'}" data-curriculum="${escapeHtml(course.curriculum || 'cn-national')}" data-source-type="${sourceType}" data-user-created="${userCreated ? '1' : '0'}" data-approved-at="${escapeHtml(course.approved_at || course.updated || '')}" data-course-name="${escapeHtml(courseName)}" data-course-desc="${escapeHtml(courseDesc)}">
      ${heroCover}
      <div class="card-header">
        <h3 class="card-title">${escapeHtml(courseName)}</h3>
        ${courseNameEn ? `<h4 class="card-title-en">${escapeHtml(courseNameEn)}</h4>` : ''}
        <p class="card-desc">${escapeHtml(courseDesc)}</p>
        <div class="card-tags">
          ${tags.join('\n          ')}
          ${extraBadges.join('\n          ')}
        </div>
      </div>
      <div class="card-footer">
        <div class="card-meta">
          ${metaParts.join('\n          ')}
        </div>
        <div style="display:flex;align-items:center;gap:8px;">
          ${likeHtml}
          ${exportBtn}
        </div>
      </div>
    </a>`;
}

/* ─── 社区链接投稿（外部托管） ─────────────────── */
// 红线：外链不混进本地排序/统计，须在原列表下单独成区。
// 这些投稿来自 community/index.json 的 hosting=external-link 条目，没有站内 hero 图；
// 以前被 sortCoursesForGallery 按 approved_at 顶到社区区前 30 位，又因默认折叠只显示 12 张，
// 结果整个社区区看起来「标题图都不见了」。
function isExternalSubmission(course) {
  return !!(course && (course.hosting === 'external-link'
    || (course.source_url && !course.hero_image)));
}

// 与 tree.html 的 externalLinkAttrs 同语义：只放行 http/https，挡 javascript:/data:。
function externalLinkAttrsSafe(url) {
  if (!url || url === '#') return 'href="#"';
  const u = String(url).trim();
  if (!/^https?:\/\//i.test(u)) {
    return 'href="#" title="链接格式不支持（仅支持 http/https）" onclick="return false;"';
  }
  return `href="${u.replace(/"/g, '&quot;')}" target="_blank" rel="noopener noreferrer nofollow"`;
}

const EXTERNAL_GLYPHS = {
  math: '📐', physics: '⚛️', chemistry: '🧪', biology: '🧬', science: '🔬',
  geography: '🗺️', history: '🏛️', chinese: '📖', english: '🔤',
  'info-tech': '💻', info_tech: '💻', art: '🎨', music: '🎵', pe: '🏃',
  psychology: '🧠', other: '🧩',
};
const EXTERNAL_SUBJECT_NAMES = {
  math: '数学', physics: '物理', chemistry: '化学', biology: '生物', science: '科学',
  geography: '地理', history: '历史', chinese: '语文', english: '英语',
  'info-tech': '信息技术', info_tech: '信息技术', other: '综合',
};

function renderExternalCard(course) {
  const url = course.download_url || course.source_url || course.url || '';
  const name = course.name || '';
  const desc = course.description_zh || course.description || '';
  const level = gradeToLevel(course.grade);
  const glyph = EXTERNAL_GLYPHS[course.subject] || '🔗';
  const subjectCN = EXTERNAL_SUBJECT_NAMES[course.subject] || course.subject || '综合';
  const tags = [`<span class="tag tag-blue">${escapeHtml(subjectCN)}</span>`];
  if (course.grade) tags.push(`<span class="tag tag-purple">${parseInt(course.grade)}年级</span>`);
  tags.push('<span class="tag tag-cyan" title="托管在作者自己的知识库/服务器">🔗 外链课件</span>');
  if (course.node_id) {
    tags.push(`<span class="tag tag-green" title="已挂载知识节点：${escapeHtml(course.node_id)}">📌 ${escapeHtml(course.node_id)}</span>`);
  }
  const meta = course.author ? `<span>👤 ${escapeHtml(course.author)}</span>` : '';
  const likeCount = getLikeCount(course.id);
  const userLiked = hasUserLiked(course.id);
  const likedClass = userLiked ? 'liked' : '';
  const likeIcon = userLiked ? '💗' : '🤍';
  const likeHtml = `<button class="ta-like-btn ${likedClass}" data-like="${escapeHtml(course.id)}" onclick="event.preventDefault();event.stopPropagation();window._toggleLike(this)" title="${userLiked ? '已点 💗 评分' : '点 💗 为此课件评分'}">
    <span class="like-icon">${likeIcon}</span>
    <span class="like-count">${likeCount}</span>
  </button>`;
  return `<a ${externalLinkAttrsSafe(url)} class="course-card" data-subject="${escapeHtml(course.subject)}" data-course-id="${escapeHtml(course.id)}" data-grade="${course.grade || ''}" data-level="${level}" data-status="community" data-curriculum="${escapeHtml(course.curriculum || 'cn-national')}" data-source-type="${isUserCreatedCourse(course) ? 'user' : 'batch'}" data-user-created="${isUserCreatedCourse(course) ? '1' : '0'}" data-approved-at="${escapeHtml(course.approved_at || course.updated || '')}" data-course-name="${escapeHtml(name)}" data-course-desc="${escapeHtml(desc)}">
      <div class="card-cover-external">
        <span class="cover-glyph">${glyph}</span>
        <span class="cover-hint">外部托管 · 新标签打开</span>
        <span class="cover-badge">🔗 LINK</span>
      </div>
      <div class="card-header">
        <h3 class="card-title">${escapeHtml(name)}</h3>
        ${course.name_en ? `<h4 class="card-title-en">${escapeHtml(course.name_en)}</h4>` : ''}
        <p class="card-desc">${escapeHtml(desc || '作者在自己知识库中托管的社区投稿课件')}</p>
        <div class="card-tags">${tags.join('\n          ')}</div>
      </div>
      <div class="card-footer"><div class="card-meta">${meta}</div><div style="display:flex;align-items:center;gap:8px;">${likeHtml}</div></div>
    </a>`;
}

/* ─── 渲染课件列表 ───────────────────────────── */
function renderCourses(grid, courses, addCard = null, renderer = renderCourseCard) {
  if (!grid || !courses.length) return;

  // 一次 innerHTML 插入代替 1000+ 次 createElement/appendChild：
  // 全量渲染时后者是一个明显的长任务，会把首屏交互卡住。
  const parts = [];
  courses.forEach(course => {
    try {
      parts.push(renderer(course));
    } catch (err) {
      // 单个课件渲染失败不应拖垮整组
      console.error(`[TeachAny] 课件 ${course?.id || '?'} 渲染失败，跳过:`, err);
    }
  });
  if (!parts.length) return;
  const html = parts.join('');
  if (addCard && addCard.parentNode === grid) {
    addCard.insertAdjacentHTML('beforebegin', html);
  } else {
    grid.insertAdjacentHTML('beforeend', html);
  }
}

/* ─── 加载"其他知识"图谱，提取课程ID ─── */
async function loadOtherTreeCourseIds() {
  const urls = [
    // 本地开发优先读本地；线上如果 Pages CDN 未刷新，再用 raw main 兜底。
    './data/trees/other/user-generated.json',
    'https://raw.githubusercontent.com/weponusa/teachany-courseware/main/data/trees/other/user-generated.json',
    'https://www.teachany.cn/data/trees/other/user-generated.json'
  ];
  for (const url of urls) {
    try {
      const resp = await fetch(url, { cache: 'default' });
      if (!resp.ok) continue;
      const tree = await resp.json();
      const ids = new Set();
      (tree.domains || []).forEach(domain => {
        (domain.nodes || []).forEach(node => {
          (node.courses || []).forEach(cid => ids.add(cid));
        });
      });
      console.log(`[TeachAny] 其他知识图谱包含 ${ids.size} 个课程ID (${url})`);
      return ids;
    } catch (e) {
      console.warn('[TeachAny] 加载 other/user-generated.json 失败:', url, e.message);
    }
  }
  return new Set();
}

/* ─── 初始化 Gallery ────────────────────────── */
async function initGallery() {
  try {
    const [registry, otherCourseIds] = await Promise.all([
      loadRegistryOnce(),
      loadOtherTreeCourseIds()
    ]);
    
    // 按 status + 权威知识图谱归属分组
    const official = [];
    const community = [];
    const other = [];
    const externalLinks = [];

    registry.courses.forEach(c => {
      if (isExternalSubmission(c)) {
        externalLinks.push(c);
      } else if (c.status === 'official') {
        official.push(c);
      } else if (otherCourseIds.has(c.id)) {
        // 只要属于权威 other/user-generated.json，才归入“其他知识”。
        // 不再用 status=course 兜底，否则课标内节点（如古典诗词）会被误放入“其他知识”。
        other.push({ ...c, curriculum: 'other' });
      } else {
        community.push(c);
      }
    });

    console.log(`[TeachAny] 官方: ${official.length}, 社区: ${community.length}, 链接投稿: ${externalLinks.length}, 其他知识: ${other.length}`);

    // 数据没拉到时给出明确提示，避免看起来像"课件被删了"
    if (!registry.courses.length) {
      const g = document.getElementById('communityGrid') || document.getElementById('officialGrid');
      if (g) {
        g.innerHTML = '<div style="grid-column:1/-1;padding:22px;border:1px solid #f0c36d;background:#fffbeb;border-radius:12px;color:#7c4a03;line-height:1.7">'
          + '<strong>课件列表这次没加载出来</strong>'
          + '<div style="margin:6px 0 12px;font-size:14px">网络请求超时或数据索引中断，<b>不是课件丢失</b>。稍等几秒重试即可。</div>'
          + '<button type="button" onclick="location.reload()" style="min-height:44px;padding:8px 18px;border-radius:10px;border:1px solid #d97706;background:#fff7ed;color:#92400e;cursor:pointer">重新加载</button>'
          + '</div>';
      }
      console.warn('[TeachAny] 课件数为 0，已显示重试提示');
      return;
    }

    // 点赞后端在国内链路常超时，绝不阻塞卡片渲染；回包后增量刷新已有按钮。
    // 放在渲染之后由 idle 触发，连 6 个跨域请求也不去抢首屏连接。

    // 渲染官方课件
    const officialGrid = document.getElementById('officialGrid');
    if (officialGrid) {
      renderCourses(officialGrid, official);
      console.log(`[TeachAny] ✓ 渲染 ${official.length} 个官方课件`);
    }

    // 渲染社区课件（用户共创优先，再按发布时间倒序）
    const communityGrid = document.getElementById('communityGrid');
    if (communityGrid) {
      const addCard = communityGrid.querySelector('.course-card-add');
      const sortedCommunity = sortCoursesForGallery(community, true);
      renderCourses(communityGrid, sortedCommunity, addCard);
      const userCount = community.filter(isUserCreatedCourse).length;
      console.log(`[TeachAny] ✓ 渲染 ${community.length} 个社区课件（用户共创 ${userCount}）`);
      const userCountEl = document.getElementById('communityUserCount');
      if (userCountEl) userCountEl.textContent = String(userCount);
    }

    // 链接投稿单独成区：不参与本地课件排序/统计，不占用社区区默认 12 个展示位
    const externalGrid = document.getElementById('externalLinksGrid');
    if (externalGrid) {
      renderCourses(externalGrid, sortCoursesForGallery(externalLinks, false), null, renderExternalCard);
      console.log(`[TeachAny] ✓ 渲染 ${externalLinks.length} 个链接投稿（独立区）`);
    }

    // 渲染其他知识课件（来自 other/user-generated.json 图谱）
    const otherCoursesGrid = document.getElementById('otherCoursesGrid');
    if (otherCoursesGrid) {
      renderCourses(otherCoursesGrid, other);
      console.log(`[TeachAny] ✓ 渲染 ${other.length} 个其他知识课件`);
    }
    const otherCoursesCount = document.getElementById('otherCoursesCount');
    if (otherCoursesCount) otherCoursesCount.textContent = `${other.length} 个课件`;
    const otherCoursesEmpty = document.getElementById('otherCoursesEmpty');
    if (otherCoursesEmpty) otherCoursesEmpty.style.display = other.length ? 'none' : 'block';

    // 更新统计数字
    updateStats({
      total: official.length + community.length + other.length,
      official: official.length,
      community: community.length
    });

    // ★ 关键修复：渲染完成后，主动触发一次筛选以更新计数和空状态
    if (typeof applyFilters === 'function') {
      applyFilters();
      console.log('[TeachAny] ✓ 已触发 applyFilters');
    }

    const scheduleLikes = () => primeLikeCounts(registry.courses.map(c => c.id));
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(scheduleLikes, { timeout: 3000 });
    } else {
      setTimeout(scheduleLikes, 800);
    }

  } catch (error) {
    console.error('[TeachAny] Failed to load coursewares:', error);
  }
}

/* ─── 更新统计信息 ───────────────────────────── */
function updateStats(stats) {
  const statElements = {
    'stat-total': stats.total,
    'stat-official': stats.official,
    'stat-community': stats.community
  };

  Object.entries(statElements).forEach(([id, value]) => {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  });
}

/* ─── 导出 API ──────────────────────────────── */
window.TeachAnyUnifiedLoader = {
  loadRegistry,
  getRegistry: loadRegistryOnce,
  initGallery,
  renderCourseCard,
  primeLikeCounts,
  getLikeCount,
  clearCache: () => localStorage.removeItem(CACHE_KEY)
};

// 注：缓存清理已在文件顶部的 _purgeAllRegistryCache() 中完成

// 自动初始化
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initGallery);
} else {
  initGallery();
}
