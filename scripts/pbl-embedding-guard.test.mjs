// PBL 向量索引与查询一致性守护
// node scripts/pbl-embedding-guard.test.mjs
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { PBL_EMBED_MODEL, PBL_EMBED_DIM } from '../functions/_lib/pbl-embeddings.js';
import { formatCourseInfo } from '../functions/_lib/pbl-context.js';
import { buildProposeCurriculumMessages } from '../functions/_lib/pbl-propose-curriculum-prompts.js';
import { buildVerifyRelevanceMessages } from '../functions/_lib/pbl-verify-relevance-prompts.js';
import { buildReviewCurriculumMessages } from '../functions/_lib/pbl-review-curriculum-prompts.js';
import { buildValidateMatchMessages } from '../functions/_lib/pbl-validate-match-prompts.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = file => readFileSync(resolve(root, file), 'utf8');
const embFile = JSON.parse(read('data/pbl/node-embeddings.json'));
const embMap = new Map((embFile.nodes || []).map(({ id, e }) => [id, e]));

let embedReply = null;
let embedDown = false;
async function localFetch(uri, init) {
  if (String(uri).endsWith('/api/pbl/embed')) {
    if (embedDown) throw new Error('offline test');
    return new Response(JSON.stringify(embedReply || {}), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const file = resolve(root, String(uri).split('?')[0].replace(/^\.\//, ''));
  if (!file.startsWith(root) || !existsSync(file)) return new Response('', { status: 404 });
  return new Response(readFileSync(file));
}

const quiet = { log() {}, info() {}, warn() {}, error() {}, debug() {} };
const win = {};
new Function('window', 'fetch', 'localStorage', 'console', read('assets/scripts/pbl-path.js'))(
  win, localFetch, { getItem: () => null, setItem() {} }, quiet,
);
const b = win.PBLPathBuilder;
await b.loadUnifiedIndex();

test('索引元数据与查询侧模型常量一致，且覆盖全部 K12 候选节点', () => {
  assert.equal(embFile.model, PBL_EMBED_MODEL);
  assert.equal(embFile.dim, PBL_EMBED_DIM);
  assert.equal(embFile.version, 3);
  assert.ok(embFile.count >= 2400, `count=${embFile.count}`);
  assert.equal(embMap.size, embFile.count);
  for (const { id, e } of embFile.nodes) {
    assert.equal(e.length, PBL_EMBED_DIM, id);
    assert.ok(e.every(Number.isFinite), id);
  }
  for (const system of ['cn', 'ap', 'cambridge', 'ib', 'us']) {
    assert.ok(embFile.systems?.[system] > 0, system);
  }
  const cnPool = b._getRecallScopePool('', 'k12', null, ['cn'], null);
  const missing = cnPool.filter(n => !embMap.has(n.id)).map(n => n.id);
  assert.deepEqual(missing, [], '中国课标 K12 候选必须全部有向量');
  // 此前旧索引缺失的信息科技整科与部分科学节点必须已补齐。
  for (const id of ['it-m-data-analysis', 'it-m-iot-project', 'it-m-algorithm-design', 'it-m-web-development', 'it-m-ai-modeling']) {
    assert.ok(embMap.has(id), id);
  }
  const ibSample = b._getRecallScopePool('', 'k12', null, ['ib'], null)[0];
  assert.ok(ibSample && embMap.has(ibSample.id), '国际课标节点必须保留索引覆盖');
});

test('查询向量模型或维度与索引不一致时拒绝混合计算', async () => {
  const builder = Object.create(b);
  builder.pblEmbedModel = PBL_EMBED_MODEL;
  builder.pblEmbedDim = PBL_EMBED_DIM;
  builder._embeddingsLoaded = true;
  builder.pblEmbeddingsMap = embMap;

  embedReply = { vector: new Array(PBL_EMBED_DIM).fill(0.1), dim: PBL_EMBED_DIM, model: 'openai/text-embedding-3-small' };
  assert.equal(await builder._embedPBLQuery('项目目标：一次函数'), null);

  embedReply = { vector: new Array(PBL_EMBED_DIM * 2).fill(0.1), dim: PBL_EMBED_DIM * 2, model: PBL_EMBED_MODEL };
  assert.equal(await builder._embedPBLQuery('项目目标：一次函数'), null);

  embedReply = { vector: new Array(PBL_EMBED_DIM).fill(0.1), dim: PBL_EMBED_DIM, model: PBL_EMBED_MODEL };
  assert.equal((await builder._embedPBLQuery('项目目标：一次函数')).length, PBL_EMBED_DIM);
});

test('远端模型索引在查询失败时退到词项，不混用本地 hash 查询向量', async () => {
  const builder = Object.create(b);
  builder.pblEmbedModel = PBL_EMBED_MODEL;
  builder.pblEmbedDim = PBL_EMBED_DIM;
  builder._embeddingsLoaded = true;
  builder.pblEmbeddingsMap = embMap;
  builder._activeBlueprint = null;
  const pool = b._getRecallScopePool('', 'k12', null, ['cn'], null)
    .filter(n => (parseInt(n.grade, 10) || 0) >= 7 && (parseInt(n.grade, 10) || 0) <= 9);
  embedDown = true;
  try {
    const rows = await builder._retrieveByVectorSimilarityForQuery('一次函数', pool, 5, '');
    assert.deepEqual(rows, []);
    assert.deepEqual(await builder._retrieveByVectorSimilarity(pool, '一次函数', null, 5), []);
  } finally {
    embedDown = false;
  }
});

test('local-hash-v1 索引仍允许离线查询', async () => {
  const builder = Object.create(b);
  builder.pblEmbedModel = 'local-hash-v1';
  builder.pblEmbedDim = PBL_EMBED_DIM;
  builder._embeddingsLoaded = true;
  const pool = b._getRecallScopePool('', 'k12', null, ['cn'], null).slice(0, 40);
  builder.pblEmbeddingsMap = new Map(pool.map(n => [n.id, builder._localHashEmbed(builder._nodeEmbedText(n), PBL_EMBED_DIM)]));
  const rows = await builder._retrieveByVectorSimilarityForQuery('一次函数', pool, 5, '');
  assert.ok(Array.isArray(rows));
});

// ─── 大学层分片：覆盖度、按需加载、一致性校验 ───
const uniManifest = JSON.parse(read('data/pbl/node-embeddings-university.json'));
const uniShards = (uniManifest.shards || []).map(s => ({
  file: s.file,
  meta: JSON.parse(read(`data/pbl/${s.file}`)),
}));
const uniFile = {
  ...uniManifest,
  nodes: uniManifest.shards?.length
    ? uniShards.flatMap(s => s.meta.nodes || [])
    : (uniManifest.nodes || []),
};
const uniMap = new Map((uniFile.nodes || []).map(({ id, e }) => [id, e]));

function stubBuilder(shard, status = 200) {
  const calls = [];
  const local = async (uri) => {
    const u = String(uri);
    calls.push(u);
    if (u.includes('node-embeddings-university.json')) {
      if (status !== 200) return new Response('', { status });
      return new Response(JSON.stringify(shard), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(read('data/pbl/node-embeddings.json'));
  };
  const w = {};
  new Function('window', 'fetch', 'localStorage', 'console', read('assets/scripts/pbl-path.js'))(
    w, local, { getItem: () => null, setItem() {} }, quiet,
  );
  const sb = w.PBLPathBuilder;
  // 主索引视为已加载，只观察分片行为
  sb._embeddingsLoaded = true;
  sb._universityEmbeddingsLoaded = false;
  sb.pblEmbeddingsMap = new Map();
  sb.pblEmbedModel = PBL_EMBED_MODEL;
  sb.pblEmbedDim = PBL_EMBED_DIM;
  return { sb, calls };
}

test('大学层分片元数据与主索引一致，且覆盖全部大学候选节点', () => {
  assert.equal(uniFile.scope, 'university');
  assert.equal(uniFile.version, 3);
  assert.equal(uniFile.model, embFile.model);
  assert.equal(uniFile.dim, embFile.dim);
  assert.equal(uniFile.textVersion, embFile.textVersion);
  assert.equal(uniFile.count, uniMap.size);
  assert.ok(uniMap.size > 7000, `count=${uniMap.size}`);
  // Cloudflare Pages 单文件上限 25 MiB：大学层索引必须走分片清单，且每片都要低于上限
  assert.ok(Array.isArray(uniManifest.shards) && uniManifest.shards.length > 0, '大学层索引缺少 shards 清单');
  assert.equal(uniManifest.shardCount, uniManifest.shards.length);
  assert.equal(uniManifest.nodes.length, 0, '清单文件不应内联向量');
  assert.ok((statSync(resolve(root, 'data/pbl/node-embeddings-university.json')).size) < 1024 * 1024);
  for (const s of uniShards) {
    const bytes = statSync(resolve(root, 'data/pbl', s.file)).size;
    assert.ok(bytes < 25 * 1024 * 1024, `${s.file} ${(bytes / 1048576).toFixed(2)}MB 超过 Pages 25MiB 上限`);
    assert.equal(s.meta.scope, 'university');
    assert.equal(s.meta.model, embFile.model);
    assert.equal(s.meta.dim, embFile.dim);
    assert.equal(s.meta.textVersion, embFile.textVersion);
    assert.equal(s.meta.shardCount, uniShards.length);
    assert.equal(s.meta.count, (s.meta.nodes || []).length);
  }
  const shardCount = uniShards.reduce((n, s) => n + s.meta.nodes.length, 0);
  assert.equal(shardCount, uniMap.size);
  for (const { id, e } of uniFile.nodes) {
    assert.equal(e.length, PBL_EMBED_DIM, id);
    assert.ok(e.every(Number.isFinite), id);
    assert.ok(!embMap.has(id), `大学节点不应重复出现在主索引: ${id}`);
  }
  const uniPool = b._getRecallScopePool('', 'full', null, ['cn'], null)
    .filter(n => b._isUniversityNode(n));
  assert.ok(uniPool.length > 7000);
  assert.deepEqual(uniPool.filter(n => !uniMap.has(n.id)).map(n => n.id), [],
    '大学层召回池必须全部有向量');
});

// ─── 大学层中文课程信息 overlay：覆盖度、文本加厚、提示词下发 ───
const enrichFile = JSON.parse(read('data/pbl/university-enrichment.json'));
const overlay = enrichFile.nodes || {};

test('中文增强 overlay 覆盖大学层，且只作用于大学节点', () => {
  assert.equal(enrichFile.scope, 'university');
  assert.equal(enrichFile.version, 1);
  assert.ok(Object.keys(overlay).length >= 7153, `count=${Object.keys(overlay).length}`);
  assert.equal(enrichFile.count, Object.keys(overlay).length);
  assert.ok(Object.keys(enrichFile.labels?.subjects || {}).length >= 18);
  assert.ok(Object.keys(enrichFile.labels?.domains || {}).length >= 140);
  // 抽样校验字段质量（与生成脚本的 validEntry 同口径）
  for (const id of Object.keys(overlay).slice(0, 200)) {
    const e = overlay[id];
    assert.ok(/[\u4e00-\u9fff]/.test(e.definition_zh), id);
    assert.ok(e.definition_zh.length >= 12 && e.definition_zh.length <= 180, id);
    assert.ok(e.subject_label && e.domain_label, id);
    assert.ok(Array.isArray(e.curriculum_points) && e.curriculum_points.length >= 2, id);
    assert.ok(Array.isArray(e.tags) && e.tags.length >= 3, id);
  }
  const uniPool = b._getRecallScopePool('', 'full', null, ['cn'], null)
    .filter(n => b._isUniversityNode(n));
  const enriched = uniPool.filter(n => n.curriculumEnriched && n.definition_zh);
  assert.ok(enriched.length >= uniPool.length - 1,
    `中文增强覆盖 ${enriched.length}/${uniPool.length}`);
  const k12Pool = b._getRecallScopePool('', 'k12', null, ['cn'], null);
  assert.ok(k12Pool.length > 0 && k12Pool.every(n => !n.definition_zh && !n.curriculumEnriched),
    'K12 节点不得被大学层 overlay 改动');
});

test('中文课程信息进入向量文本、词法检索文本与候选描述', () => {
  const sample = b.unifiedIndex.get('ce-foundation-design')
    || b.unifiedIndex.get(Object.keys(overlay)[0]);
  assert.ok(sample && sample.curriculumEnriched, '抽样节点应为已增强的大学节点');
  const embedText = b._nodeEmbedText(sample);
  assert.ok(embedText.includes(sample.definition_zh.slice(0, 12)));
  assert.ok(embedText.includes(`领域:${sample.domain_label}`));
  assert.ok(embedText.includes(`学科:${sample.subject_label}`));
  assert.ok(sample.curriculum_points.some(p => embedText.includes(p)));
  const searchText = b._nodeSearchText(sample);
  assert.ok(searchText.includes(sample.definition_zh.slice(0, 12)));
  assert.ok(searchText.includes(sample.domain_label));
  // K12 向量文本不受影响（保证主索引无需重算即可继续服务）
  const k12 = k12PoolSample();
  assert.ok(!b._nodeEmbedText(k12).includes('领域:'));
  const lite = b._enrichCandidateForMatch(sample);
  assert.ok(/[\u4e00-\u9fff]/.test(lite.definition), '候选描述应为中文');
  assert.ok(lite.courseInfo.includes('课程要点:'), '课程要点须作为独立字段下发');
  assert.ok(lite.courseInfo.includes(`领域:${sample.domain_label}`));
  assert.ok(lite.courseInfo.includes(`学科:${sample.subject_label}`));
  assert.equal(b._enrichCandidateForMatch(k12).courseInfo, '', 'K12 候选不应带课程信息');
});

function k12PoolSample() {
  return b._getRecallScopePool('', 'k12', null, ['cn'], null)[0];
}

test('课程信息渲染进各阶段审核提示词', () => {
  assert.equal(formatCourseInfo({}), '');
  const info = formatCourseInfo({ courseInfo: '课程要点:理解基础承载力 | 领域:土木工程' });
  assert.ok(info.startsWith(' | 课程要点:'));
  const lite = { index: 0, name: '基础工程设计', subject: 'civil-engineering', grade: 0,
    definition: '中文描述', courseInfo: '课程要点:理解基础承载力 | 领域:土木工程' };
  const propose = buildProposeCurriculumMessages({ goal: '基础工程课程设计', candidates: [lite] });
  assert.ok(propose[1].content.includes('课程要点:理解基础承载力'));
  const verify = buildVerifyRelevanceMessages({ goal: '基础工程课程设计', matched: [lite] });
  assert.ok(verify[1].content.includes('课程要点:理解基础承载力'));
  // 大学/成人项目：课程要点不得被当作「无操作支撑的背景知识」剔除
  const uniVerify = buildVerifyRelevanceMessages({ goal: '大学土木专业：基础工程课程设计与浅基础承载力计算实施方案', matched: [lite] });
  assert.ok(uniVerify[0].content.includes('课程要点'), uniVerify[0].content.slice(-200));
  assert.ok(uniVerify[0].content.includes('不得因「只是背景知识」'));
  const review = buildReviewCurriculumMessages({ goal: '大学基础工程课程设计', nodes: [lite] });
  assert.ok(review[1].content.includes('课程要点:理解基础承载力'));
  const uniReview = buildReviewCurriculumMessages({
    goal: '大学基础工程课程设计', projectSpec: { gradeLevel: 'university' }, nodes: [lite],
  });
  assert.ok(uniReview[0].content.includes('不得因「只是背景知识」'));
  const validate = buildValidateMatchMessages({ goal: '大学基础工程课程设计', linked: [lite] });
  assert.ok(validate[1].content.includes('课程要点:理解基础承载力'));
  const uniValidate = buildValidateMatchMessages({
    goal: '大学基础工程课程设计', projectSpec: { gradeLevel: 'university' }, linked: [lite],
  });
  assert.ok(uniValidate[0].content.includes('按专业课程覆盖判断'));
  const k12Validate = buildValidateMatchMessages({ goal: '小学声音实验室', linked: [lite] });
  assert.ok(!k12Validate[0].content.includes('按专业课程覆盖判断'), 'K12 提示词不得混入大学口径');
  // 混合候选（K12 + 大学）时下发「K12 优先、大学可选」分层提示；纯 K12 候选不下发
  const k12Lite = { index: 0, name: '一次函数', subject: 'math', grade: 8, definition: '函数定义' };
  const k12Propose = buildProposeCurriculumMessages({ goal: '一次函数项目', candidates: [k12Lite] });
  assert.ok(!k12Propose[0].content.includes('优先选 K12 节点'), '纯 K12 候选不应出现分层提示');
  const mixedPropose = buildProposeCurriculumMessages({ goal: '基础工程课程设计', candidates: [k12Lite, lite] });
  assert.ok(mixedPropose[0].content.includes('优先选 K12 节点'));
  assert.ok(mixedPropose[0].content.includes('不超过所选的 1/3'));
});

test('大学层向量分片记录了同源中文增强元数据', () => {
  assert.equal(uniFile.textVersion, embFile.textVersion);
  assert.equal(uniFile.enrichment?.source, 'data/pbl/university-enrichment.json');
  assert.ok(uniFile.enrichment?.covered >= 7153, JSON.stringify(uniFile.enrichment));
  assert.equal(embFile.enrichment, null, 'K12 主索引不加载大学层 overlay');
});

test('仅大学池触发分片加载，模型/维度/范围不符时整片跳过', async () => {
  const ids = uniFile.nodes.slice(0, 3).map(n => n.id);
  const goodShard = { scope: 'university', model: PBL_EMBED_MODEL, dim: PBL_EMBED_DIM,
    nodes: ids.map((id, i) => ({ id, e: new Array(PBL_EMBED_DIM).fill(0.1 * (i + 1)) })) };
  const k12Pool = b._getRecallScopePool('', 'k12', null, ['cn'], null);
  const uniPool = b._getRecallScopePool('', 'full', null, ['cn'], null)
    .filter(n => b._isUniversityNode(n)).slice(0, 3);

  const { sb, calls } = stubBuilder(goodShard);
  await sb._loadPBLEmbeddings({ pool: k12Pool });
  assert.equal(calls.filter(u => u.includes('university')).length, 0, 'K12 项目不得加载大学分片');
  assert.equal(sb.pblEmbeddingsMap.size, 0);
  await sb._loadPBLEmbeddings({ pool: uniPool });
  assert.equal(calls.filter(u => u.includes('university')).length, 1);
  assert.deepEqual([...sb.pblEmbeddingsMap.keys()], ids);
  await sb._loadPBLEmbeddings({ university: true });
  assert.equal(calls.filter(u => u.includes('university')).length, 1, '分片只加载一次');

  for (const bad of [
    { ...goodShard, model: 'openai/text-embedding-3-small' },
    { ...goodShard, dim: PBL_EMBED_DIM * 2 },
    { ...goodShard, scope: 'k12' },
  ]) {
    const stub = stubBuilder(bad);
    await stub.sb._loadPBLEmbeddings({ university: true });
    assert.equal(stub.sb.pblEmbeddingsMap.size, 0, JSON.stringify(bad).slice(0, 80));
    assert.equal(stub.calls.filter(u => u.includes('university')).length, 1);
  }
  const missing = stubBuilder(goodShard, 404);
  await missing.sb._loadPBLEmbeddings({ university: true });
  assert.equal(missing.sb.pblEmbeddingsMap.size, 0, '分片缺失时只跳过分片，不破坏主索引');
});

test('大学层分片清单：逐片加载合并，任一片缺失或元数据不符则整片放弃', async () => {
  const ids = uniFile.nodes.slice(0, 6).map(n => n.id);
  const vec = i => new Array(PBL_EMBED_DIM).fill(0.05 + i * 0.01);
  const manifest = {
    version: 3, scope: 'university', model: PBL_EMBED_MODEL, dim: PBL_EMBED_DIM,
    count: 6, textVersion: embFile.textVersion, nodes: [], shardCount: 2,
    shards: [
      { file: 'node-embeddings-university-1.json', count: 3 },
      { file: 'node-embeddings-university-2.json', count: 3 },
    ],
  };
  const shardA = {
    scope: 'university', model: PBL_EMBED_MODEL, dim: PBL_EMBED_DIM, shard: 1, shardCount: 2, count: 3,
    nodes: ids.slice(0, 3).map((id, i) => ({ id, e: vec(i) })),
  };
  const shardB = {
    ...shardA, shard: 2,
    nodes: ids.slice(3).map((id, i) => ({ id, e: vec(i + 3) })),
  };
  const build = (override = {}) => {
    const calls = [];
    const local = async (uri) => {
      const u = String(uri);
      calls.push(u);
      if (/node-embeddings-university-\d+\.json$/.test(u)) {
        const idx = /-(\d+)\.json$/.exec(u)[1];
        if (override.missingShard === Number(idx)) return new Response('', { status: 404 });
        const payload = override.badShard === Number(idx)
          ? { ...(idx === '1' ? shardA : shardB), ...override.badPayload }
          : (idx === '1' ? shardA : shardB);
        return new Response(JSON.stringify(payload));
      }
      if (u.includes('node-embeddings-university.json')) return new Response(JSON.stringify(manifest));
      return new Response(read('data/pbl/node-embeddings.json'));
    };
    const w = {};
    new Function('window', 'fetch', 'localStorage', 'console', read('assets/scripts/pbl-path.js'))(
      w, local, { getItem: () => null, setItem() {} }, quiet,
    );
    const sb = w.PBLPathBuilder;
    sb._embeddingsLoaded = true;
    sb._universityEmbeddingsLoaded = false;
    sb.pblEmbeddingsMap = new Map();
    sb.pblEmbedModel = PBL_EMBED_MODEL;
    sb.pblEmbedDim = PBL_EMBED_DIM;
    return { sb, calls };
  };

  const ok = build();
  await ok.sb._loadPBLEmbeddings({ university: true });
  assert.deepEqual([...ok.sb.pblEmbeddingsMap.keys()], ids, '两个分片应合并进同一向量表');
  assert.equal(ok.calls.filter(u => /node-embeddings-university-\d+\.json$/.test(u)).length, 2);
  await ok.sb._loadPBLEmbeddings({ university: true });
  assert.equal(ok.calls.filter(u => /node-embeddings-university-\d+\.json$/.test(u)).length, 2, '分片只加载一次');

  const missing = build({ missingShard: 2 });
  await missing.sb._loadPBLEmbeddings({ university: true });
  assert.equal(missing.sb.pblEmbeddingsMap.size, 0, '缺片时不得只合并前一片（避免半套向量）');

  for (const badPayload of [
    { model: 'openai/text-embedding-3-small' },
    { dim: PBL_EMBED_DIM * 2 },
    { scope: 'k12' },
  ]) {
    const bad = build({ badShard: 2, badPayload });
    await bad.sb._loadPBLEmbeddings({ university: true });
    assert.equal(bad.sb.pblEmbeddingsMap.size, 0, JSON.stringify(badPayload));
  }
});

test('大学池的向量召回能用分片向量打分', async () => {
  const ids = uniFile.nodes.slice(0, 8).map(n => n.id);
  const shard = { scope: 'university', model: PBL_EMBED_MODEL, dim: PBL_EMBED_DIM,
    nodes: ids.map((id, i) => ({ id, e: new Array(PBL_EMBED_DIM).fill(0.1 + i * 0.01) })) };
  const calls = [];
  const local = async (uri, init) => {
    const u = String(uri);
    calls.push(u);
    if (u.endsWith('/api/pbl/embed')) {
      return new Response(JSON.stringify({ vector: new Array(PBL_EMBED_DIM).fill(0.2), dim: PBL_EMBED_DIM, model: PBL_EMBED_MODEL }));
    }
    if (u.includes('node-embeddings-university.json')) return new Response(JSON.stringify(shard));
    return new Response(read('data/pbl/node-embeddings.json'));
  };
  const w = {};
  new Function('window', 'fetch', 'localStorage', 'console', read('assets/scripts/pbl-path.js'))(
    w, local, { getItem: () => null, setItem() {} }, quiet,
  );
  const sb = w.PBLPathBuilder;
  await sb.loadUnifiedIndex();
  const pool = b._getRecallScopePool('', 'full', null, ['cn'], null)
    .filter(n => ids.includes(n.id));
  const rows = await sb._retrieveByVectorSimilarity(pool, '基础工程浅基础课程设计', null, 8);
  assert.ok(rows.length > 0, '大学层候选应有向量召回结果');
  assert.ok(rows.every(r => r._vectorScore > 0));
  assert.ok(calls.some(u => u.includes('node-embeddings-university.json')));
});
