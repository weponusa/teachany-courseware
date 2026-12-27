#!/usr/bin/env node
/**
 * 构建 PBL 课标节点 embedding 索引
 *   --scope=k12（默认）：全部课标体系 G1-12 节点 → data/pbl/node-embeddings.json
 *   --scope=university：运行时大学层候选池（cn、grade=0、非外部）→ data/pbl/node-embeddings-university.json
 *
 *   OPENROUTER_KEY=sk-... node scripts/build-pbl-embeddings.mjs
 *   OPENROUTER_KEY=sk-... node scripts/build-pbl-embeddings.mjs --scope=university
 *   node scripts/build-pbl-embeddings.mjs --scope=university --dry-run
 *   node scripts/build-pbl-embeddings.mjs --out=/tmp/node-embeddings.json
 *   node scripts/build-pbl-embeddings.mjs --local   # 离线 hash 兜底
 *
 * 与运行时同源：
 * - 节点集合来自 assets/scripts/pbl-path.js 的 unifiedIndex 与 _isUniversityNode()
 * - 文本使用生产 _nodeEmbedText()，避免构建脚本与浏览器召回文本漂移
 * - 模型/维度来自 functions/_lib/pbl-embeddings.js，与查询侧共用同一常量
 * - API 任意批次失败都会中止，不会把 local hash 混入远端模型索引
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PBL_EMBED_MODEL, PBL_EMBED_DIM } from '../functions/_lib/pbl-embeddings.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data/pbl/node-embeddings.json');
const UNIVERSITY_OUT = path.join(ROOT, 'data/pbl/node-embeddings-university.json');
const LOCAL_MODEL = 'local-hash-v1';
// v2：大学层中文增强 overlay 进入 _nodeEmbedText()；K12 文本未变，但两个索引统一版本便于守护校验。
const TEXT_VERSION = 'prod-nodeEmbedText-v2-uni-zh';
const K12_SYSTEMS = ['cn', 'ap', 'cambridge', 'ib', 'us'];
const DEFAULT_BATCH = 40;
const RETRY_DELAYS = [1500, 3000, 6000];

const args = process.argv.slice(2);
const hasFlag = name => args.includes(`--${name}`);
const getArg = (name, fallback = '') => {
  const hit = args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  if (hit.includes('=')) return hit.split('=').slice(1).join('=');
  // 支持 `--out /path` 空格写法；此前只认 `--out=`，空格写法会静默拿到空串
  const idx = args.indexOf(hit);
  const next = args[idx + 1];
  if (next !== undefined && !next.startsWith('--')) return next;
  return fallback;
};
const dryRun = hasFlag('dry-run');
const useLocal = hasFlag('local');
const scope = getArg('scope', 'k12');
if (!['k12', 'university'].includes(scope)) {
  console.error(`未知 --scope=${scope}（仅支持 k12 / university）`);
  process.exit(1);
}
const limit = Math.max(0, parseInt(getArg('limit', '0'), 10) || 0);
const batchSize = Math.max(1, parseInt(getArg('batch', '0'), 10) || DEFAULT_BATCH);
const outPath = path.resolve(getArg('out', scope === 'university' ? UNIVERSITY_OUT : OUT));

function read(p) {
  return fs.readFileSync(p, 'utf8');
}

function localHashEmbed(text, dim = PBL_EMBED_DIM) {
  const vec = new Array(dim).fill(0);
  const tokens = String(text || '').match(/[\u4e00-\u9fa5a-zA-Z0-9]{2,12}/g) || [];
  for (const t of tokens) {
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let k = 0; k < 5; k++) {
      const idx = Math.abs((h + k * 2654435761) % dim);
      vec[idx] += 1;
    }
  }
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0)) || 1;
  return vec.map(v => v / norm);
}

// 在 Node 中加载浏览器同一份脚本，仅允许读取本地静态数据文件。
async function loadBuilder() {
  const localFetch = async (url) => {
    const clean = String(url).replace(/^\.\//, '').replace(/\?.*$/, '');
    const fp = path.join(ROOT, clean);
    if (!fs.existsSync(fp)) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
    const body = read(fp);
    return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
  };
  const win = {};
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    new Function('window', 'fetch', read(path.join(ROOT, 'assets/scripts/pbl-path.js')))(win, localFetch);
    const builder = win.PBLPathBuilder;
    await builder.loadUnifiedIndex();
    return builder;
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
}

function collectTargetNodes(builder, scope = 'k12') {
  const grades = n => parseInt(n.grade, 10) || 0;
  const base = [...builder.unifiedIndex.values()]
    .filter(n => n
      && !n.isExternal
      && n.layer !== 'external'
      && !String(n.id || '').startsWith('ext-'));
  if (scope === 'university') {
    // 与生产 _isUniversityNode() / _isMatchingPoolNode() 的大学候选池完全一致：
    // cn 体系、grade=0（或 isUniversity）、非外部节点。
    return base
      .filter(n => builder._isUniversityNode(n))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }
  return base
    .filter(n => K12_SYSTEMS.includes(n.system)
      && !n.isUniversity
      && grades(n) >= 1 && grades(n) <= 12)
    .sort((a, b) => K12_SYSTEMS.indexOf(a.system) - K12_SYSTEMS.indexOf(b.system)
      || grades(a) - grades(b) || String(a.id).localeCompare(String(b.id)));
}

function loadKey() {
  return String(process.env.OPENROUTER_KEY || process.env.OPENROUTER_API_KEY || '').trim();
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function embedBatch(key, texts) {
  const body = JSON.stringify({
    model: PBL_EMBED_MODEL,
    input: texts,
    dimensions: PBL_EMBED_DIM,
  });
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS.length; attempt++) {
    try {
      const resp = await fetch('https://openrouter.ai/api/v1/embeddings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
          'HTTP-Referer': 'https://www.teachany.cn',
          'X-Title': 'TeachAny-PBL-Embed-Build',
        },
        body,
      });
      const raw = await resp.text();
      if (!resp.ok) {
        if (resp.status === 429 || resp.status >= 500) {
          lastErr = new Error(`embed ${resp.status}: ${raw.slice(0, 160)}`);
          if (attempt < RETRY_DELAYS.length) {
            await sleep(RETRY_DELAYS[attempt]);
            continue;
          }
        }
        throw new Error(`embed ${resp.status}: ${raw.slice(0, 200)}`);
      }
      const data = JSON.parse(raw);
      const items = data?.data || [];
      if (items.length !== texts.length) {
        throw new Error(`embed count mismatch ${items.length}/${texts.length}`);
      }
      const vectors = [...items]
        .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        .map(x => (x.embedding || []).map(Number));
      for (const vec of vectors) {
        if (vec.length !== PBL_EMBED_DIM) {
          throw new Error(`embedding dim mismatch: expected ${PBL_EMBED_DIM}, got ${vec.length}`);
        }
        if (vec.some(n => !Number.isFinite(n))) throw new Error('embedding contains non-finite value');
      }
      const usage = data.usage || {};
      return {
        vectors,
        promptTokens: Number(usage.prompt_tokens) || 0,
        costUsd: Number.isFinite(Number(usage.cost))
          ? Number(usage.cost)
          : (Number(usage.prompt_tokens) || 0) / 1e6 * 0.01,
      };
    } catch (e) {
      lastErr = e;
      // 4xx（除 429）通常是模型/参数错误，重试无意义。
      if (attempt >= RETRY_DELAYS.length || /^embed 4\d\d/.test(e.message || '')) break;
      await sleep(RETRY_DELAYS[attempt] || 1500);
    }
  }
  throw lastErr;
}

async function main() {
  const builder = await loadBuilder();
  let nodes = collectTargetNodes(builder, scope);
  console.log(`统一索引节点集合: ${nodes.length}（scope=${scope}）`);
  let enrichment = null;
  if (scope === 'university') {
    // 构建脚本通过 loadBuilder() 的 localFetch 自动加载同一份 overlay，与浏览器/运行时同源。
    // 覆盖度不足时明确报错，避免用「半加厚」文本重建向量索引。
    const covered = nodes.filter(n => n.curriculumEnriched && n.definition_zh).length;
    enrichment = { source: 'data/pbl/university-enrichment.json', covered, total: nodes.length };
    console.log(`大学层中文课程信息: ${covered}/${nodes.length} 节点`);
    if (!limit && covered < nodes.length * 0.99) {
      throw new Error(`中文增强覆盖不足 ${covered}/${nodes.length}，拒绝构建大学层向量索引`);
    }
  }
  if (limit > 0) nodes = nodes.slice(0, limit);

  const items = nodes.map(n => ({ id: n.id, name: n.name, text: builder._nodeEmbedText(n) }));
  const avgChars = Math.round(items.reduce((s, x) => s + x.text.length, 0) / Math.max(1, items.length));
  const maxChars = items.reduce((s, x) => Math.max(s, x.text.length), 0);
  console.log(`节点文本: avg ${avgChars} chars, max ${maxChars} chars`);
  if (dryRun) {
    items.slice(0, 5).forEach(n => console.log('-', n.id, n.name, '|', n.text.slice(0, 100)));
    const estTokens = Math.ceil(items.reduce((s, x) => s + x.text.length, 0) * 0.9);
    console.log(`dry-run: 目标模型 ${PBL_EMBED_MODEL} @${PBL_EMBED_DIM}，未调用 API，未写入 ${outPath}`);
    console.log(`token 粗估 ${estTokens}，按当前 $0.01/M 约 $${(estTokens / 1e6 * 0.01).toFixed(5)}`);
    return;
  }

  const built = [];
  let promptTokens = 0;
  let costUsd = 0;
  const usedModel = useLocal ? LOCAL_MODEL : PBL_EMBED_MODEL;

  if (useLocal) {
    console.log(`本地 hash 模式（无需 API）：model=${LOCAL_MODEL}, dim=${PBL_EMBED_DIM}`);
    for (const n of items) built.push({ id: n.id, e: localHashEmbed(n.text) });
  } else {
    const key = loadKey();
    if (!key) {
      console.error('缺少 OPENROUTER_KEY / OPENROUTER_API_KEY；拒绝静默回退到 hash。需要离线构建请显式加 --local。');
      process.exit(1);
    }
    console.log(`开始调用 ${PBL_EMBED_MODEL} @${PBL_EMBED_DIM}，${items.length} 节点 / 每批 ${batchSize}`);
    for (let i = 0; i < items.length; i += batchSize) {
      const batch = items.slice(i, i + batchSize);
      process.stdout.write(`embed ${i + 1}-${i + batch.length}/${items.length} ... `);
      const res = await embedBatch(key, batch.map(n => n.text));
      batch.forEach((n, j) => built.push({
        id: n.id,
        // 4 位小数与旧索引精度一致，cosine 误差可忽略，体积约降至原始浮点输出的 1/3。
        e: res.vectors[j].map(v => Number(v.toFixed(4))),
      }));
      promptTokens += res.promptTokens;
      costUsd += res.costUsd;
      console.log(`ok (tokens ${res.promptTokens}, cost $${res.costUsd.toFixed(6)})`);
      await sleep(150);
    }
  }

  const uniqueIds = new Set(built.map(n => n.id));
  if (built.length !== items.length || uniqueIds.size !== items.length) {
    throw new Error(`构建结果不完整或 ID 重复: built=${built.length}, unique=${uniqueIds.size}, expected=${items.length}`);
  }
  const bad = built.find(n => !Array.isArray(n.e) || n.e.length !== PBL_EMBED_DIM || n.e.some(v => !Number.isFinite(v)));
  if (bad) throw new Error(`节点向量无效: ${bad.id}`);

  const systems = {};
  items.forEach(n => {
    const sys = builder.unifiedIndex.get(n.id)?.system || 'unknown';
    systems[sys] = (systems[sys] || 0) + 1;
  });
  const out = {
    version: 3,
    scope,
    model: usedModel,
    dim: PBL_EMBED_DIM,
    builtAt: new Date().toISOString(),
    count: built.length,
    textVersion: TEXT_VERSION,
    enrichment,
    systems,
    usage: useLocal ? null : { promptTokens, costUsd: Number(costUsd.toFixed(6)) },
    nodes: built,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const payload = JSON.stringify(out);
  // Cloudflare Pages 单文件上限 25 MiB：大学层索引（26MB+）直接发布会让整次 Pages 部署失败，
  // 线上静默停在旧版本。超过阈值时拆成多个分片，outPath 只保留元数据 + shards 清单。
  const SINGLE_FILE_LIMIT = 20 * 1024 * 1024;
  const SHARD_BUDGET = 16 * 1024 * 1024;
  if (Buffer.byteLength(payload) > SINGLE_FILE_LIMIT) {
    const dir = path.dirname(outPath);
    const base = path.basename(outPath).replace(/\.json$/, '');
    const chunks = [];
    let cur = [];
    let curBytes = 0;
    for (const node of built) {
      const nb = Buffer.byteLength(JSON.stringify(node)) + 1;
      if (cur.length && curBytes + nb > SHARD_BUDGET) {
        chunks.push(cur);
        cur = [];
        curBytes = 0;
      }
      cur.push(node);
      curBytes += nb;
    }
    if (cur.length) chunks.push(cur);
    // 清掉上一次构建可能留下的旧分片，避免残留文件继续被发布
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith(`${base}-`) && f.endsWith('.json') && /-\d+\.json$/.test(f)) {
        fs.unlinkSync(path.join(dir, f));
      }
    }
    const shards = [];
    chunks.forEach((nodes, i) => {
      const file = `${base}-${i + 1}.json`;
      const shardObj = {
        version: 3,
        scope,
        model: usedModel,
        dim: PBL_EMBED_DIM,
        builtAt: out.builtAt,
        textVersion: TEXT_VERSION,
        shard: i + 1,
        shardCount: chunks.length,
        count: nodes.length,
        nodes,
      };
      fs.writeFileSync(path.join(dir, file), JSON.stringify(shardObj));
      shards.push({ file, count: nodes.length });
    });
    const manifest = { ...out, nodes: [], shardCount: shards.length, shards };
    const tmpPath = `${outPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(manifest));
    fs.renameSync(tmpPath, outPath);
    const sizes = shards.map(s => `${s.file} ${(fs.statSync(path.join(dir, s.file)).size / 1024 / 1024).toFixed(2)}MB`)
      .join(', ');
    console.log(`✅ wrote ${outPath}（清单 ${(fs.statSync(outPath).size / 1024).toFixed(0)}KB，${built.length} nodes 拆为 ${shards.length} 个分片：${sizes}）`);
  } else {
    const tmpPath = `${outPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, payload);
    fs.renameSync(tmpPath, outPath);
    const mb = (fs.statSync(outPath).size / 1024 / 1024).toFixed(2);
    console.log(`✅ wrote ${outPath} (${built.length} nodes, model=${usedModel}, dim=${PBL_EMBED_DIM}, ${mb} MB)`);
  }
  if (!useLocal) console.log(`本次构建：tokens=${promptTokens}，实际费用 $${costUsd.toFixed(6)}`);
}

main().catch(e => {
  console.error(e?.stack || e);
  process.exit(1);
});
