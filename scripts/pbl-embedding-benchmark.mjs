#!/usr/bin/env node
/**
 * PBL 向量召回模型对比基准（真实 OpenRouter embeddings API）
 *
 *   OPENROUTER_API_KEY=... node scripts/pbl-embedding-benchmark.mjs \
 *     --texts=raw,clean --budget-usd=0.25
 *
 * 设计原则：
 * 1. 与生产同源：直接加载 assets/scripts/pbl-path.js，使用同一 _nodeEmbedText/_buildVectorQuery、
 *    同一 CN K12 候选池（此处限定 G7-9 以便聚焦初中 PBL）和同一余弦排名。
 * 2. 同模型、同维度、同输入：每个候选模型均重新嵌入同一批节点文本，查询与文档使用同一模型，
 *    不把本地 hash 与远端模型向量混算。
 * 3. 预算硬门禁：调用前按保守 token 估计与端点实时单价检查预算，超过即跳过/中止；
 *    实际 tokens 与 cost 以 OpenRouter 响应 usage 为准并落盘。
 * 4. 可缓存：向量按 model|dim|sha256(text) 缓存在临时目录，重跑不重复计费。
 * 5. 不修改生产索引与默认配置；仅输出评测结果。
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const API_URL = 'https://openrouter.ai/api/v1/embeddings';

// 2026-12-26 通过 OpenRouter /models/{id}/endpoints 核对的官方 prompt 单价（USD / 百万 tokens）。
// 脚本启动时仍会实时查询端点；此处仅作查询失败时的兜底，避免预算门禁失效。
const FALLBACK_PRICE_PER_MTOK = {
  'openai/text-embedding-3-small': 0.02,
  'openai/text-embedding-3-large': 0.13,
  'qwen/qwen3-embedding-4b': 0.02,
  'qwen/qwen3-embedding-8b': 0.01,
  'baai/bge-m3': 0.01,
  'google/gemini-embedding-001': 0.15,
  'cohere/embed-v4.0': 0.12,
  'intfloat/multilingual-e5-large': 0.01,
};

const MODEL_CONFIGS = [
  { slug: '3-small-512', model: 'openai/text-embedding-3-small', dim: 512 },
  { slug: '3-large-1024', model: 'openai/text-embedding-3-large', dim: 1024 },
  { slug: 'qwen3-4b-512', model: 'qwen/qwen3-embedding-4b', dim: 512 },
  { slug: 'qwen3-4b-1024', model: 'qwen/qwen3-embedding-4b', dim: 1024 },
  { slug: 'qwen3-8b-512', model: 'qwen/qwen3-embedding-8b', dim: 512 },
  { slug: 'qwen3-8b-1024', model: 'qwen/qwen3-embedding-8b', dim: 1024 },
  { slug: 'bge-m3-512', model: 'baai/bge-m3', dim: 512 },
  { slug: 'bge-m3-1024', model: 'baai/bge-m3', dim: 1024 },
  { slug: 'gemini-768', model: 'google/gemini-embedding-001', dim: 768 },
  { slug: 'cohere-v4-512', model: 'cohere/embed-v4.0', dim: 512 },
];

const args = process.argv.slice(2);
const getArg = (name, fallback = '') => {
  const hit = args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes('=') ? hit.split('=').slice(1).join('=') : 'true';
};
const BUDGET_USD = Number(getArg('budget-usd', '0.25'));
const TEXT_VARIANTS = getArg('texts', 'raw').split(',').map(s => s.trim()).filter(Boolean);
const MODEL_FILTER = getArg('models', 'all');
const OUT_FILE = getArg('out', '/tmp/pbl-embedding-benchmark-results.json');
const CACHE_DIR = getArg('cache-dir', '/tmp/pbl-embed-bench-cache');
const BATCH_SIZE = Math.max(1, Number(getArg('batch', '32')));
const POOL_SCOPE = getArg('pool', 'junior');

if (!['raw', 'clean'].includes(...TEXT_VARIANTS) || TEXT_VARIANTS.some(v => !['raw', 'clean'].includes(v))) {
  console.error('仅支持 --texts=raw,clean');
  process.exit(2);
}
if (!Number.isFinite(BUDGET_USD) || BUDGET_USD <= 0) {
  console.error('--budget-usd 必须为正数');
  process.exit(2);
}
const selectedConfigs = MODEL_FILTER === 'all'
  ? MODEL_CONFIGS
  : MODEL_CONFIGS.filter(c => MODEL_FILTER.split(',').map(s => s.trim()).includes(c.slug));
if (!selectedConfigs.length) {
  console.error('未匹配到模型配置:', MODEL_FILTER);
  process.exit(2);
}

const API_KEY = (process.env.OPENROUTER_API_KEY || process.env.OPENROUTER_KEY || '').trim();
if (!API_KEY) {
  console.error('缺少 OPENROUTER_API_KEY');
  process.exit(2);
}

const read = p => fs.readFileSync(p, 'utf8');
const sha1 = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 24);

function loadJson(p) {
  return JSON.parse(read(p));
}

// 与浏览器同源加载：把 ./data/... 映射为本地静态文件；禁止任何网络访问（嵌入调用单独走 OpenRouter）。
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

function subjectLabel(builder, node) {
  try { return builder._subjectLabel(node.subject) || node.subject || ''; } catch { return node.subject || ''; }
}

// 原始生产文本：与 PBLPathBuilder._nodeEmbedText() 完全一致。
function rawNodeText(builder, node) {
  return builder._nodeEmbedText(node);
}

// 清洗候选：只做无损去重（definition / curriculum_points / key_concepts 常整句重复），
// 并限制内容长度；不依赖学科词典，不删除有信息字段。
function cleanNodeText(builder, node) {
  const norm = s => String(s || '').replace(/\s+/g, ' ').trim();
  const key = s => norm(s).toLowerCase().replace(/[\s，。；：、（）()【】《》“”"'‘’·.,;:!?！？—\-]/g, '');
  const name = norm(builder._resolveNodeDisplayName(node));
  const en = norm(node.name_en);
  const parts = [name, en && en !== name ? en : ''];
  const seen = new Set();
  const content = [];
  let contentChars = 0;
  const push = (text, maxLen) => {
    const s = norm(text).slice(0, maxLen);
    const k = key(s);
    if (!s || !k || seen.has(k)) return;
    // 仅跳过完全重复与近似重复（前缀相同且长度相近），保留不同表述。
    for (const prev of seen) {
      if (prev === k) return;
      if (prev.length > 12 && k.length > 12 && (prev.startsWith(k) || k.startsWith(prev))) return;
    }
    if (contentChars + s.length > 520) return;
    seen.add(k);
    content.push(s);
    contentChars += s.length;
  };
  push(node.definition || node.description || '', 240);
  (node.curriculum_points || []).slice(0, 4).forEach(cp => push(cp, 240));
  (node.key_concepts || []).slice(0, 4).forEach(kc => push(kc, 160));
  (node.tags || []).slice(0, 6).forEach(t => push(t, 40));
  const subj = subjectLabel(builder, node);
  const grade = node.gradeLabel || (node.grade > 0 ? `G${node.grade}` : '');
  return [parts[0], parts[1], ...content, subj ? `学科:${subj}` : '', grade].filter(Boolean).join(' | ');
}

async function fetchPricing(model) {
  try {
    const resp = await fetch(`https://openrouter.ai/api/v1/models/${model}/endpoints`, {
      headers: { Authorization: `Bearer ${API_KEY}` },
    });
    const data = await resp.json();
    const ep = (data?.data?.endpoints || [])[0];
    const p = Number(ep?.pricing?.prompt);
    if (resp.ok && Number.isFinite(p) && p >= 0) {
      return { pricePerMTok: p * 1e6, source: 'openrouter-endpoints' };
    }
  } catch { /* fall through */ }
  const fallback = FALLBACK_PRICE_PER_MTOK[model];
  return { pricePerMTok: Number.isFinite(fallback) ? fallback : null, source: 'fallback' };
}

function cacheFile(config) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  return path.join(CACHE_DIR, `${config.slug}.json`);
}

function loadCache(config) {
  const file = cacheFile(config);
  if (!fs.existsSync(file)) return { entries: {}, file };
  try {
    const j = loadJson(file);
    return { entries: j.entries || {}, file };
  } catch {
    return { entries: {}, file };
  }
}

function saveCache(cache) {
  fs.writeFileSync(cache.file, JSON.stringify({ entries: cache.entries }));
}

class BudgetExceededError extends Error {}
class ModelApiError extends Error {}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function callEmbeddings(config, inputs, pricing, spent) {
  const estToks = Math.ceil(inputs.reduce((s, t) => s + String(t).length, 0) * 1.2);
  const estCost = (estToks / 1e6) * (pricing.pricePerMTok || 0);
  if (spent.total + estCost > BUDGET_USD) {
    throw new BudgetExceededError(`预算不足：预计本批 $${estCost.toFixed(5)}，已用 $${spent.total.toFixed(5)}，上限 $${BUDGET_USD}`);
  }
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const resp = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${API_KEY}`,
          'HTTP-Referer': 'https://www.teachany.cn',
          'X-Title': 'TeachAny-PBL-Embed-Benchmark',
        },
        body: JSON.stringify({
          model: config.model,
          input: inputs,
          dimensions: config.dim,
        }),
      });
      const raw = await resp.text();
      if (!resp.ok) {
        if (resp.status === 429 || resp.status >= 500) {
          lastErr = new Error(`HTTP ${resp.status}: ${raw.slice(0, 160)}`);
          await sleep(1500 * 2 ** attempt);
          continue;
        }
        throw new ModelApiError(`HTTP ${resp.status}: ${raw.slice(0, 200)}`);
      }
      const data = JSON.parse(raw);
      const items = data?.data || [];
      if (items.length !== inputs.length) {
        throw new ModelApiError(`返回数量不符 ${items.length}/${inputs.length}`);
      }
      const sorted = [...items].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
      const vectors = sorted.map(x => (x.embedding || []).map(Number));
      for (const v of vectors) {
        if (v.length !== config.dim) {
          throw new ModelApiError(`维度不符：请求 ${config.dim}，返回 ${v.length}`);
        }
        if (v.some(n => !Number.isFinite(n))) throw new ModelApiError('向量包含非有限数值');
      }
      const usage = data.usage || {};
      const promptTokens = Number(usage.prompt_tokens) || 0;
      const cost = Number.isFinite(Number(usage.cost))
        ? Number(usage.cost)
        : (promptTokens / 1e6) * (pricing.pricePerMTok || 0);
      spent.total += cost;
      spent.promptTokens += promptTokens;
      spent.apiCalls += 1;
      return { vectors, promptTokens, cost };
    } catch (e) {
      if (e instanceof BudgetExceededError || e instanceof ModelApiError) throw e;
      lastErr = e;
      if (attempt === 3) break;
      await sleep(1500 * 2 ** attempt);
    }
  }
  throw new ModelApiError(`嵌入调用失败（已重试）: ${lastErr?.message || lastErr}`);
}

async function embedAll(config, texts, pricing, spent, cache) {
  const missing = new Map();
  const keys = texts.map(t => `${config.model}|${config.dim}|${sha1(t)}`);
  texts.forEach((t, i) => { if (!cache.entries[keys[i]]) missing.set(keys[i], t); });
  const missKeys = [...missing.keys()];
  for (let i = 0; i < missKeys.length; i += BATCH_SIZE) {
    const batchKeys = missKeys.slice(i, i + BATCH_SIZE);
    const batchTexts = batchKeys.map(k => missing.get(k));
    const { vectors, promptTokens } = await callEmbeddings(config, batchTexts, pricing, spent);
    batchKeys.forEach((k, j) => {
      cache.entries[k] = {
        e: vectors[j],
        t: Math.max(1, Math.round(promptTokens / batchKeys.length)),
      };
    });
    saveCache(cache);
    process.stdout.write(`  ${config.slug}: ${Math.min(i + BATCH_SIZE, missKeys.length)}/${missKeys.length} 新嵌入\n`);
  }
  return texts.map((t, i) => cache.entries[keys[i]].e);
}

function cosine(a, b) {
  if (!a?.length || !b?.length || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const d = Math.sqrt(na) * Math.sqrt(nb);
  return d > 0 ? dot / d : -1;
}

function rankOfGold(rankedIds, goldIds) {
  const set = new Set(goldIds);
  const ranks = rankedIds
    .map((id, i) => (set.has(id) ? i + 1 : 0))
    .filter(Boolean);
  const first = ranks[0] || null;
  const in10 = ranks.filter(r => r <= 10).length;
  return {
    firstGoldRank: first,
    top1: first === 1,
    top3: !!first && first <= 3,
    hit5: !!first && first <= 5,
    recall10: goldIds.length ? in10 / goldIds.length : 0,
    mrr10: first && first <= 10 ? 1 / first : 0,
  };
}

function aggregate(perCase, totalGold) {
  const n = perCase.length;
  const avg = xs => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
  return {
    cases: n,
    goldTotal: totalGold,
    top1: perCase.filter(c => c.top1).length / n,
    top3: perCase.filter(c => c.top3).length / n,
    hit5: perCase.filter(c => c.hit5).length / n,
    recall10: avg(perCase.map(c => c.recall10)),
    mrr10: avg(perCase.map(c => c.mrr10)),
    medianRank: (() => {
      const rs = perCase.map(c => c.firstGoldRank || 999).sort((a, b) => a - b);
      return rs[Math.floor(rs.length / 2)];
    })(),
  };
}

async function main() {
  console.log(`加载生产统一索引（pool=${POOL_SCOPE}）…`);
  const builder = await loadBuilder();
  let pool = builder._getRecallScopePool('', 'k12', null, ['cn'], null);
  if (POOL_SCOPE === 'junior') {
    pool = pool.filter(n => { const g = parseInt(n.grade, 10) || 0; return g >= 7 && g <= 9; });
  } else if (POOL_SCOPE !== 'k12') {
    throw new Error('--pool 仅支持 junior / k12');
  }
  const poolIds = new Set(pool.map(n => n.id));
  const evalData = loadJson(path.join(ROOT, 'data/pbl/embedding-benchmark-cases.json'));
  const cases = evalData.cases;
  for (const c of cases) {
    for (const id of c.gold) {
      if (!poolIds.has(id)) throw new Error(`评测集目标节点不在池内或不存在: ${c.id} -> ${id}`);
    }
  }
  console.log(`候选池 ${pool.length} 节点；评测集 ${cases.length} 例 / ${new Set(cases.flatMap(c => c.gold)).size} 个目标节点`);

  // 关键词通道基线（与主流程 _autonomousKeywordRecall 参数一致，无 LLM、无 embedding）
  const kwHits = cases.map(c => builder._autonomousKeywordRecall(c.goal, null, null, {
    pool, selectedSystems: ['cn'], limit: 32,
  }));
  const kwPerCase = cases.map((c, i) => {
    const hits = kwHits[i];
    const rankedIds = hits.map(n => n.id);
    const r = rankOfGold(rankedIds, c.gold);
    return {
      id: c.id, ...r,
      top3Names: hits.slice(0, 3).map(n => n.name),
    };
  });
  const keywordBaseline = {
    aggregate: aggregate(kwPerCase, new Set(cases.flatMap(c => c.gold)).size),
    perCase: kwPerCase,
  };
  console.log('关键词基线:', JSON.stringify(keywordBaseline.aggregate));

  // 文本变体
  const textVariants = {};
  for (const variant of TEXT_VARIANTS) {
    const texts = pool.map(n => variant === 'clean' ? cleanNodeText(builder, n) : rawNodeText(builder, n));
    const lens = texts.map(t => t.length).sort((a, b) => a - b);
    textVariants[variant] = {
      texts,
      avgChars: Math.round(lens.reduce((a, b) => a + b, 0) / lens.length),
      maxChars: lens[lens.length - 1],
      queryTexts: cases.map(c => builder._buildVectorQuery(c.goal, null)),
      stressQueries: (evalData.stressCases || []).map(g => builder._buildVectorQuery(g, null)),
    };
    console.log(`文本变体 ${variant}: avgChars=${textVariants[variant].avgChars}, maxChars=${textVariants[variant].maxChars}`);
  }

  const result = {
    generatedAt: new Date().toISOString(),
    pool: { scope: POOL_SCOPE, size: pool.length, subjectCounts: {} },
    evalCases: cases.length,
    stressCases: evalData.stressCases || [],
    budgetUsd: BUDGET_USD,
    textVariants: Object.fromEntries(Object.entries(textVariants).map(([k, v]) => [k, { avgChars: v.avgChars, maxChars: v.maxChars }])),
    keywordBaseline,
    configurations: [],
    failures: [],
  };
  for (const n of pool) {
    result.pool.subjectCounts[n.subject] = (result.pool.subjectCounts[n.subject] || 0) + 1;
  }

  const spent = { total: 0, promptTokens: 0, apiCalls: 0 };
  for (const config of selectedConfigs) {
    const pricing = await fetchPricing(config.model);
    if (pricing.pricePerMTok == null) {
      result.failures.push({ slug: config.slug, model: config.model, error: '无法获取模型单价' });
      console.error(`✗ ${config.slug}: 无法获取模型单价，跳过`);
      continue;
    }
    const cache = loadCache(config);
    for (const variant of TEXT_VARIANTS) {
      const tv = textVariants[variant];
      const allTexts = [...tv.texts, ...tv.queryTexts, ...tv.stressQueries];
      const estTokens = Math.ceil(allTexts.reduce((s, t) => s + t.length, 0) * 1.2);
      const estCostUsd = (estTokens / 1e6) * pricing.pricePerMTok;
      if (spent.total + estCostUsd > BUDGET_USD) {
        console.error(`✗ ${config.slug}/${variant}: 预计 $${estCostUsd.toFixed(5)} 超出剩余预算，跳过`);
        result.failures.push({ slug: config.slug, variant, error: `预算上限不足（预计 $${estCostUsd.toFixed(5)}，剩余 $${(BUDGET_USD - spent.total).toFixed(5)}）` });
        continue;
      }
      console.log(`\n▶ ${config.slug} (${config.model}, dim=${config.dim}) text=${variant} 预估上限 $${estCostUsd.toFixed(5)}`);
      const before = { ...spent };
      try {
        const vectors = await embedAll(config, allTexts, pricing, spent, cache);
        const docVecs = vectors.slice(0, tv.texts.length);
        const qVecs = vectors.slice(tv.texts.length, tv.texts.length + tv.queryTexts.length);
        const stressVecs = vectors.slice(tv.texts.length + tv.queryTexts.length);

        const vectorRowsByCase = [];
        const perCase = cases.map((c, qi) => {
          const ranked = pool.map((n, i) => ({ n, s: cosine(qVecs[qi], docVecs[i]) }))
            .sort((a, b) => b.s - a.s || a.n.id.localeCompare(b.n.id));
          // 与主流程一致：向量通道先按阈值过滤并截到 90，再进入统一 RRF。
          vectorRowsByCase.push(ranked
            .filter(x => x.s > 0.08)
            .slice(0, 90)
            .map(x => ({ ...x.n, _vectorScore: x.s, matchReason: '向量召回' })));
          const r = rankOfGold(ranked.map(x => x.n.id), c.gold);
          return {
            id: c.id,
            subject: c.subject,
            ...r,
            top5: ranked.slice(0, 5).map(x => ({
              id: x.n.id, name: x.n.name, subject: x.n.subject,
              score: Number(x.s.toFixed(4)), gold: c.gold.includes(x.n.id),
            })),
          };
        });
        const metrics = aggregate(perCase, new Set(cases.flatMap(c => c.gold)).size);
        // 同池、同关键词召回、按主流程 _rankRecallChannels 融合，衡量模型升级对进入 LLM 前排序的实际影响。
        const fusedPerCase = cases.map((c, qi) => {
          const fused = builder._rankRecallChannels(pool, [kwHits[qi], [], vectorRowsByCase[qi], []], 100);
          return { id: c.id, ...rankOfGold(fused.map(n => n.id), c.gold) };
        });
        const fusedMetrics = aggregate(fusedPerCase, new Set(cases.flatMap(c => c.gold)).size);
        const stress = (evalData.stressCases || []).map((goal, si) => {
          const ranked = pool.map((n, i) => ({ n, s: cosine(stressVecs[si], docVecs[i]) }))
            .sort((a, b) => b.s - a.s || a.n.id.localeCompare(b.n.id));
          return {
            goal,
            top3: ranked.slice(0, 3).map(x => ({ id: x.n.id, name: x.n.name, subject: x.n.subject, score: Number(x.s.toFixed(4)) })),
            maxScore: Number(ranked[0].s.toFixed(4)),
            p50Score: Number(ranked[Math.floor(ranked.length / 2)].s.toFixed(4)),
          };
        });
        const run = {
          slug: config.slug,
          model: config.model,
          dim: config.dim,
          textVariant: variant,
          pricePerMTok: pricing.pricePerMTok,
          priceSource: pricing.source,
          embeddingBytesPerEntry: config.dim * 4,
          estimatedIndexMbForPool: Number(((config.dim * pool.length * 7.5) / 1024 / 1024).toFixed(2)),
          apiCallsThisRun: spent.apiCalls - before.apiCalls,
          promptTokensThisRun: spent.promptTokens - before.promptTokens,
          costUsdThisRun: Number((spent.total - before.total).toFixed(6)),
          estFullCostUsdForPool: Number(((estTokens / 1e6) * pricing.pricePerMTok).toFixed(6)),
          metrics,
          fusedMetrics,
          stress,
          perCase,
        };
        result.configurations.push(run);
        console.log(`✓ ${config.slug}/${variant}: Top1=${(metrics.top1 * 100).toFixed(1)}% Top3=${(metrics.top3 * 100).toFixed(1)}% Hit5=${(metrics.hit5 * 100).toFixed(1)}% MRR@10=${metrics.mrr10.toFixed(3)} Recall@10=${(metrics.recall10 * 100).toFixed(1)}% 本次花费 $${run.costUsdThisRun}`);
      } catch (e) {
        const msg = e instanceof BudgetExceededError ? e.message : (e?.message || String(e));
        result.failures.push({ slug: config.slug, model: config.model, variant, error: msg });
        console.error(`✗ ${config.slug}/${variant}: ${msg}`);
        if (e instanceof BudgetExceededError) {
          console.error('预算已达上限，停止其余调用。');
          break;
        }
      }
    }
  }

  result.actualSpentUsd = Number(spent.total.toFixed(6));
  result.actualPromptTokens = spent.promptTokens;
  result.actualApiCalls = spent.apiCalls;
  fs.mkdirSync(path.dirname(path.resolve(OUT_FILE)), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(result, null, 2));
  console.log(`\n实际花费 $${result.actualSpentUsd}，tokens=${spent.promptTokens}，API 调用=${spent.apiCalls}`);
  console.log(`结果写入 ${OUT_FILE}`);

  console.log('\n汇总（本评测集）:');
  console.log('config'.padEnd(20), 'text'.padEnd(6), 'Top1'.padEnd(7), 'Top3'.padEnd(7), 'Hit5'.padEnd(7), 'MRR@10'.padEnd(8), 'Recall10', 'cost($)');
  const fmt = (label, variant, a, cost) => console.log(
    label.padEnd(20), variant.padEnd(6),
    `${(a.top1 * 100).toFixed(1)}%`.padEnd(7),
    `${(a.top3 * 100).toFixed(1)}%`.padEnd(7),
    `${(a.hit5 * 100).toFixed(1)}%`.padEnd(7),
    a.mrr10.toFixed(3).padEnd(8),
    `${(a.recall10 * 100).toFixed(1)}%`.padEnd(9),
    cost
  );
  fmt('keyword-baseline', '-', keywordBaseline.aggregate, '0');
  for (const c of result.configurations) fmt(c.slug, c.textVariant, c.metrics, c.costUsdThisRun.toFixed(6));
  console.log('\n关键词+向量融合（主流程 RRF，Top1/Top3/MRR@10）:');
  for (const c of result.configurations) {
    console.log(
      c.slug.padEnd(20), c.textVariant.padEnd(6),
      `Top1 ${(c.fusedMetrics.top1 * 100).toFixed(1)}%`.padEnd(14),
      `Top3 ${(c.fusedMetrics.top3 * 100).toFixed(1)}%`.padEnd(14),
      `MRR@10 ${c.fusedMetrics.mrr10.toFixed(3)}`,
    );
  }
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
