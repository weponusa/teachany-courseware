const INDEX_KEY = 'community:games:index';
const GAME_PREFIX = 'community:game:';

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders() },
  });
}

function htmlResponse(html, status = 200) {
  return new Response(html, {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', ...corsHeaders() },
  });
}

async function getIndex(kv) {
  const raw = await kv.get(INDEX_KEY);
  return raw ? JSON.parse(raw) : [];
}

async function saveIndex(kv, index) {
  await kv.put(INDEX_KEY, JSON.stringify(index));
}

function makeId() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function extractGameId(url) {
  const path = new URL(url).pathname;
  const match = path.match(/^\/api\/community-games\/([^\/]+)$/);
  return match ? match[1] : null;
}

export async function onRequestOptions() {
  return new Response(null, { headers: corsHeaders() });
}

export async function onRequestGet(context) {
  const gameId = extractGameId(context.request.url);
  const kv = context.env.COMMUNITY_GAMES;

  if (gameId) {
    const html = await kv.get(`${GAME_PREFIX}${gameId}`);
    if (html) return htmlResponse(html);
    return new Response('游戏不存在', { status: 404, headers: corsHeaders() });
  }

  const index = await getIndex(kv);
  return jsonResponse(index);
}

export async function onRequestPost(context) {
  const kv = context.env.COMMUNITY_GAMES;

  try {
    const body = await context.request.json();

    // 特殊 action 支持（因 Cloudflare Pages 子路径不支持 POST）
    if (body.action === 'repair') {
      return repairAllGames(kv);
    }
    if (body.action === 'delete') {
      return deleteGameByTitle(kv, body.title);
    }
    if (body.action === 'update') {
      return updateGameHtml(kv, body.title, body.html);
    }

    const { book, levels, html } = body;

    if (!book?.title || !html || !Array.isArray(levels)) {
      return jsonResponse({ error: '缺少必要字段' }, 400);
    }

    const index = await getIndex(kv);

    const existing = index.find((g) => g.title === book.title);
    if (existing) {
      return jsonResponse({ error: '该书名已存在', entry: existing }, 409);
    }

    const id = makeId();
    const grade = book.grade || 4;
    const difficulty = grade <= 2 ? '低年级' : grade <= 4 ? '中年级' : '高年级';
    const maxNo = Math.max(55, ...index.map((g) => g.no || 0));

    const entry = {
      id,
      kind: 'custom',
      grade,
      volume: book.volume || '自制',
      no: maxNo + 1,
      title: book.title,
      author: book.author || '',
      genre: book.genre || '',
      brief: book.brief || '',
      theme: '课文博物馆',
      difficulty,
      url: `/api/community-games/${id}`,
      refined: true,
      community: true,
      createdAt: new Date().toISOString(),
    };

    await kv.put(`${GAME_PREFIX}${id}`, html);
    index.push(entry);
    await saveIndex(kv, index);

    return jsonResponse({ ok: true, entry });
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}

async function updateGameHtml(kv, title, html) {
  if (!title || !html) return jsonResponse({ error: '缺少title或html' }, 400);
  const index = await getIndex(kv);
  const game = index.find((g) => g.title === title);
  if (!game) return jsonResponse({ error: '游戏不存在' }, 404);
  await kv.put(`${GAME_PREFIX}${game.id}`, html);
  return jsonResponse({ ok: true, title, id: game.id });
}

async function deleteGameByTitle(kv, title) {
  if (!title) return jsonResponse({ error: '缺少title' }, 400);
  const index = await getIndex(kv);
  const game = index.find((g) => g.title === title);
  if (!game) return jsonResponse({ error: '游戏不存在' }, 404);
  await kv.delete(`${GAME_PREFIX}${game.id}`);
  const newIndex = index.filter((g) => g.title !== title);
  await saveIndex(kv, newIndex);
  return jsonResponse({ ok: true, deleted: title });
}

export async function onRequestPut(context) {
  try {
    const gameId = extractGameId(context.request.url);
    if (!gameId) return jsonResponse({ error: '缺少游戏ID' }, 400);

    const body = await context.request.json();
    const { html } = body;
    if (!html) return jsonResponse({ error: '缺少html字段' }, 400);

    const kv = context.env.COMMUNITY_GAMES;
    const key = `${GAME_PREFIX}${gameId}`;
    const existing = await kv.get(key);
    if (!existing) return jsonResponse({ error: '游戏不存在' }, 404);

    await kv.put(key, html);
    return jsonResponse({ ok: true, id: gameId });
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}

export async function onRequestDelete(context) {
  try {
    const gameId = extractGameId(context.request.url);
    if (!gameId) return jsonResponse({ error: '缺少游戏ID' }, 400);

    const kv = context.env.COMMUNITY_GAMES;
    const key = `${GAME_PREFIX}${gameId}`;
    const existing = await kv.get(key);
    if (!existing) return jsonResponse({ error: '游戏不存在' }, 404);

    await kv.delete(key);

    const index = await getIndex(kv);
    const newIndex = index.filter((g) => g.id !== gameId);
    await saveIndex(kv, newIndex);

    return jsonResponse({ ok: true, deleted: gameId });
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}

function fixRenderLevelSyntax(html) {
  // Fix the imgHtml bug: single-quote string concatenation with embedded
  // single quotes in onerror handler breaks JS syntax.
  // Replace:  '...src="'+(lv.image||'')+'" onerror="...||'reading scene'...'
  // With:     `...src="${lv.image||''}" onerror="...||'reading scene'...`
  
  const buggyStart = '\'<div class="stage"><div class="loading">正在打开阅读插画…</div><img alt="场景插画" src="\'+(lv.image||\'\')+\'" onerror="(async()=>{try{this.src=await agnesImage(lv.img||\'reading scene\')}catch(e){if(this.previousElementSibling)this.previousElementSibling.textContent=\'插画加载失败，继续答题吧～\'}})()" onload="if(this.previousElementSibling)this.previousElementSibling.remove()"></div>\'';
  const fixedStart = '`<div class="stage"><div class="loading">正在打开阅读插画…</div><img alt="场景插画" src="${lv.image||\'\'}" onerror="(async()=>{try{this.src=await agnesImage(lv.img||\'reading scene\')}catch(e){if(this.previousElementSibling)this.previousElementSibling.textContent=\'插画加载失败，继续答题吧～\'}})()" onload="if(this.previousElementSibling)this.previousElementSibling.remove()"></div>`';

  if (html.includes(buggyStart)) {
    html = html.replace(buggyStart, fixedStart);
  }

  // Fix scene.innerHTML: replace string concatenation with template literal
  const sceneStart = '\'<span class="scene-tag">\'+lv.tag+\'</span>\'+imgHtml+\'<p class="story">\'+lv.story+\'</p><div class="qbox"><p class="q">\'+lv.q+\'</p><p class="hint">\'+lv.hint+\'</p><div class="opts" id="opts"></div><div class="feedback" id="feedback"></div></div><div class="nav"><button class="btn btn-ghost" id="prevBtn" \'+(state.idx===0?\'style="display:none"\':\'\')+\'>&larr; 上一关</button><button class="btn btn-primary" id="nextBtn" disabled>\'+(state.idx===DATA.levels.length-1?\'查看结果 ✦\':\'下一关 &rarr;\')+\'</button></div>\'';
  const sceneFixed = '`<span class="scene-tag">${lv.tag}</span>${imgHtml}<p class="story">${lv.story}</p><div class="qbox"><p class="q">${lv.q}</p><p class="hint">${lv.hint}</p><div class="opts" id="opts"></div><div class="feedback" id="feedback"></div></div><div class="nav"><button class="btn btn-ghost" id="prevBtn" ${state.idx===0?\'style="display:none"\':\'\'}>← 上一关</button><button class="btn btn-primary" id="nextBtn" disabled>${state.idx===DATA.levels.length-1?\'查看结果 ✦\':\'下一关 →\'}</button></div>`';

  if (html.includes(sceneStart)) {
    html = html.replace(sceneStart, sceneFixed);
  }

  return html;
}

async function repairAllGames(kv) {
  try {
    const index = await getIndex(kv);
    const results = [];
    
    for (const game of index) {
      const key = `${GAME_PREFIX}${game.id}`;
      const html = await kv.get(key);
      if (!html) {
        results.push({ title: game.title, id: game.id, status: 'not_found' });
        continue;
      }
      
      const fixedHtml = fixRenderLevelSyntax(html);
      if (fixedHtml === html) {
        results.push({ title: game.title, id: game.id, status: 'already_ok' });
        continue;
      }
      
      await kv.put(key, fixedHtml);
      results.push({ title: game.title, id: game.id, status: 'fixed' });
    }
    
    return jsonResponse({ ok: true, repaired: results });
  } catch (err) {
    return jsonResponse({ error: err.message }, 500);
  }
}
