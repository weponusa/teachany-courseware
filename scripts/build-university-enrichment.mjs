#!/usr/bin/env node
/**
 * 生成大学层知识点中文增强 overlay：data/pbl/university-enrichment.json
 *
 * 输入：data/knowledge-map-data.json 中 grade=0 的大学层节点（与运行时统一索引同源）
 * 输出：每个节点的 definition_zh（中文描述）、domain_label / subject_label（中文领域与学科标签）、
 *       curriculum_points（中文课程要点）、tags（中文主题词）。
 * 这些字段只对大学层节点生效，不改原始英文 definition，也不动 K12 数据。
 *
 *   node scripts/build-university-enrichment.mjs --dry-run
 *   OPENROUTER_KEY=sk-... node scripts/build-university-enrichment.mjs --limit=20 --out=/tmp/uni-enrich-pilot.json
 *   OPENROUTER_KEY=sk-... node scripts/build-university-enrichment.mjs --resume
 *
 * 支持 --batch、--concurrency、--resume（断点续跑，已生成 id 跳过）。
 * API 失败重试；最终校验 id 集合、中文率、要点/标签数量，缺项会明确报错而非静默写出不完整文件。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'data/knowledge-map-data.json');
const OUT = path.join(ROOT, 'data/pbl/university-enrichment.json');
const LABELS = path.join(ROOT, 'data/pbl/university-labels.json');
const MODEL = 'qwen/qwen3-next-80b-a3b-instruct';
const VERSION = 1;

const args = process.argv.slice(2);
const flag = name => args.includes(`--${name}`);
const arg = (name, fallback = '') => {
  const hit = args.find(a => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes('=') ? hit.split('=').slice(1).join('=') : '';
};
const dryRun = flag('dry-run');
const resume = flag('resume');
const limit = Math.max(0, parseInt(arg('limit', '0'), 10) || 0);
const batchSize = Math.max(1, parseInt(arg('batch', '25'), 10) || 25);
const concurrency = Math.max(1, parseInt(arg('concurrency', '8'), 10) || 8);
const outPath = path.resolve(arg('out', OUT));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const source = JSON.parse(fs.readFileSync(SOURCE, 'utf8'));
const nodes = (source.nodes || [])
  .filter(n => (parseInt(n.grade, 10) || 0) === 0 && n.id && n.definition)
  .map(n => ({
    id: n.id,
    name: String(n.name || ''),
    name_en: String(n.name_en || ''),
    subject: String(n.subject || ''),
    domain: String(n.domain || ''),
    definition: String(n.definition || '').replace(/\s+/g, ' ').trim(),
  }))
  .sort((a, b) => a.id.localeCompare(b.id));
const byId = new Map(nodes.map(n => [n.id, n]));
const subjects = [...new Set(nodes.map(n => n.subject).filter(Boolean))].sort();
const domains = [...new Set(nodes.map(n => n.domain).filter(Boolean))].sort();

/** 按括号配对取第一个完整 JSON 数组：模型偶尔会把同一数组重复输出多遍，
 *  用 lastIndexOf(']') 会把多段拼在一起导致解析失败。 */
function extractJsonArray(text) {
  const s = String(text || '').trim();
  const start = s.indexOf('[');
  if (start < 0) throw new Error('响应中没有 JSON 数组');
  let depth = 0, inStr = false, escaped = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) return JSON.parse(s.slice(start, i + 1));
    }
  }
  throw new Error('响应中没有完整的 JSON 数组');
}

async function callLLM(messages, maxTokens = 2600) {
  const key = String(process.env.OPENROUTER_KEY || process.env.OPENROUTER_API_KEY || '').trim();
  if (!key) throw new Error('缺少 OPENROUTER_KEY / OPENROUTER_API_KEY');
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const resp = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
          'HTTP-Referer': 'https://www.teachany.cn',
          'X-Title': 'TeachAny-University-Enrichment',
        },
        body: JSON.stringify({ model: MODEL, messages, temperature: 0.2, max_tokens: maxTokens }),
      });
      const raw = await resp.text();
      if (!resp.ok) {
        if (resp.status === 429 || resp.status >= 500) {
          lastErr = new Error(`LLM ${resp.status}: ${raw.slice(0, 160)}`);
          await sleep(1500 * (attempt + 1));
          continue;
        }
        throw new Error(`LLM ${resp.status}: ${raw.slice(0, 200)}`);
      }
      const data = JSON.parse(raw);
      return { content: data.choices?.[0]?.message?.content || '', usage: data.usage || {} };
    } catch (e) {
      lastErr = e;
      if (/^LLM 4\d\d/.test(e.message || '')) break;
      await sleep(1000 * (attempt + 1));
    }
  }
  throw lastErr;
}

async function buildLabels() {
  if (fs.existsSync(LABELS)) {
    const cached = JSON.parse(fs.readFileSync(LABELS, 'utf8'));
    if (cached.subjects && cached.domains
      && subjects.every(s => cached.subjects[s]) && domains.every(d => cached.domains[d])) {
      console.log(`领域/学科中文标签: 复用 ${path.relative(ROOT, LABELS)}`);
      return cached;
    }
  }
  const { content } = await callLLM([
    { role: 'system', content: '你是课程知识库编辑。把大学层课程体系的英文 subject/domain 标识翻译成中文名称（4-12字，学科名与领域名要区分）。只返回 JSON 对象：{"subjects":{"<英文标识>":"中文学科名"},"domains":{"<英文标识>":"中文领域名"}}，必须覆盖输入的全部键，不要添加其它键。' },
    { role: 'user', content: JSON.stringify({ subjects, domains }) },
  ], 6000);
  const parsed = JSON.parse(content.slice(content.indexOf('{'), content.lastIndexOf('}') + 1));
  const out = { version: VERSION, model: MODEL, builtAt: new Date().toISOString(),
    subjects: parsed.subjects || {}, domains: parsed.domains || {} };
  const missing = [...subjects.filter(s => !out.subjects[s]), ...domains.filter(d => !out.domains[d])];
  if (missing.length) throw new Error(`中文标签缺失 ${missing.length} 项: ${missing.slice(0, 10).join(', ')}`);
  fs.writeFileSync(`${LABELS}.tmp-${process.pid}`, JSON.stringify(out));
  fs.renameSync(`${LABELS}.tmp-${process.pid}`, LABELS);
  console.log(`领域/学科中文标签: 新建 ${subjects.length} 学科 / ${domains.length} 领域 → ${path.relative(ROOT, LABELS)}`);
  return out;
}

function validEntry(e, id) {
  if (!e || e.id !== id) return 'id 不符';
  const zh = String(e.definition_zh || '').trim();
  if (!/[\u4e00-\u9fff]/.test(zh) || zh.length < 12 || zh.length > 180) return 'definition_zh 非中文或长度异常';
  const cp = e.curriculum_points;
  if (!Array.isArray(cp) || cp.length < 2 || cp.length > 3
    || cp.some(x => !/[\u4e00-\u9fff]/.test(String(x)) || String(x).length < 8 || String(x).length > 80)) return 'curriculum_points 不合规';
  const tags = e.tags;
  if (!Array.isArray(tags) || tags.length < 3 || tags.length > 6
    // 专业术语允许较长（如 Henderson-Hasselbalch方程、Ehrenfeucht-Fraïssé游戏）
    || tags.some(x => !String(x).trim() || String(x).length > 30)) return 'tags 不合规';
  return null;
}

const SYSTEM = `你是课程知识库编辑，为中文 PBL 项目补齐大学层知识点的课程信息。
依据每条给定的英文 definition 与中英文名称，输出忠实于原文的中文信息（可保留 TCP/IP、R/S 等必要英文术语）：
- definition_zh：1-2 句中文描述，30-90 字；原文被截断时按已有内容概括，不要补写原文没有的事实
- curriculum_points：2 条中文「课程要点」，以「理解/掌握/能/认识/会比较…」开头，各 12-40 字，描述学生应达到的学习要求；不是官方课标原文，不得虚构国家标准条款
- tags：3-5 个中文主题词或专业术语
只返回 JSON 数组，每项 {"id":原样,"definition_zh":"","curriculum_points":["",""],"tags":[""]}，id 必须与输入完全一致且不得遗漏。`;

async function main() {
  let targets = limit > 0 ? nodes.slice(0, limit) : nodes;
  let existing = {};
  let priorUsage = { promptTokens: 0, completionTokens: 0, costUsd: 0 };
  if (resume && fs.existsSync(outPath)) {
    const prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    existing = prev.nodes || {};
    // 多次续跑时累计用量，避免最后一次小批次覆盖掉全量构建的真实开销
    const u = prev.totalUsage || prev.usage || {};
    priorUsage = {
      promptTokens: Number(u.promptTokens || u.prompt_tokens) || 0,
      completionTokens: Number(u.completionTokens || u.completion_tokens) || 0,
      costUsd: Number(u.costUsd || u.cost) || 0,
    };
    targets = targets.filter(n => !existing[n.id]);
    console.log(`断点续跑: 已有 ${Object.keys(existing).length} 条，待生成 ${targets.length} 条`);
  }
  const estInput = targets.reduce((s, n) => s + (n.id.length + n.name.length + n.definition.length) / 2, 0);
  console.log(`大学层节点 ${nodes.length}，学科 ${subjects.length}，领域 ${domains.length}`);
  console.log(`本次目标 ${targets.length} 条 / 每批 ${batchSize} / 并发 ${concurrency} / 模型 ${MODEL}`);
  console.log(`输入粗估 ${Math.round(estInput)} tokens，按 $0.5/M 约 $${(estInput / 1e6 * 0.5).toFixed(3)}`);
  if (dryRun) {
    targets.slice(0, 3).forEach(n => console.log('-', n.id, '|', n.name, '|', n.definition.slice(0, 100)));
    console.log('dry-run: 未调用 API，未写文件');
    return;
  }

  const labels = await buildLabels();
  const result = { ...existing };
  const failures = [];
  let promptTokens = priorUsage.promptTokens;
  let completionTokens = priorUsage.completionTokens;
  let costUsd = priorUsage.costUsd;
  const batches = [];
  for (let i = 0; i < targets.length; i += batchSize) batches.push(targets.slice(i, i + batchSize));
  let cursor = 0;
  async function processBatch(batch, label, depth = 0) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const { content, usage } = await callLLM([
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `知识点（${batch.length} 条）：\n${JSON.stringify(batch)}` },
        ]);
        let rows;
        try {
          rows = extractJsonArray(content);
        } catch (e) {
          fs.writeFileSync(`/tmp/uni-enrich-bad-${label.replace(/[^\w-]/g, '-')}-${attempt}.txt`, content);
          throw e;
        }
        const seen = new Map(rows.map(r => [r?.id, r]));
        const bad = batch.filter(n => validEntry(seen.get(n.id), n.id));
        if (bad.length) throw new Error(`批次校验失败 ${bad.length}/${batch.length}`);
        batch.forEach(n => {
          const e = seen.get(n.id);
          result[n.id] = {
            definition_zh: String(e.definition_zh).trim(),
            domain_label: labels.domains[n.domain] || '',
            subject_label: labels.subjects[n.subject] || '',
            curriculum_points: e.curriculum_points.map(x => String(x).trim()),
            tags: e.tags.map(x => String(x).trim()).slice(0, 6),
          };
        });
        promptTokens += Number(usage.prompt_tokens) || 0;
        completionTokens += Number(usage.completion_tokens) || 0;
        if (Number.isFinite(Number(usage.cost))) costUsd += Number(usage.cost);
        console.log(`${label} ok (${batch.length} 条, 累计 ${Object.keys(result).length})`);
        return;
      } catch (e) {
        if (attempt < 2) await sleep(1200 * (attempt + 1));
      }
    }
    // 整批反复失败（多为模型 JSON 格式错误）：二分降级重试，避免一条坏数据拖累整批。
    if (batch.length > 3 && depth < 3) {
      const mid = Math.ceil(batch.length / 2);
      console.warn(`${label} 降级拆批: ${batch.length} → ${mid}/${batch.length - mid}`);
      await processBatch(batch.slice(0, mid), `${label}a`, depth + 1);
      await processBatch(batch.slice(mid), `${label}b`, depth + 1);
      return;
    }
    batch.forEach(n => failures.push(`${n.id}: 批次生成失败`));
    console.warn(`${label} 放弃 ${batch.length} 条`);
  }
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= batches.length) return;
      await processBatch(batches[idx], `batch ${idx + 1}/${batches.length}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, batches.length) }, worker));

  const missing = (limit > 0 ? targets : nodes).filter(n => !result[n.id]).map(n => n.id);
  if (missing.length && !resume) throw new Error(`增强不完整，缺 ${missing.length} 条（如 ${missing.slice(0, 5).join(', ')}），未写入`);
  const out = {
    version: VERSION,
    scope: 'university',
    model: MODEL,
    builtAt: new Date().toISOString(),
    count: Object.keys(result).length,
    labels: { subjects: labels.subjects, domains: labels.domains },
    // usage 为累计总量（全量构建 + 所有续跑），便于核对真实开销
    usage: { promptTokens, completionTokens, costUsd: Number(costUsd.toFixed(6)) },
    failures: failures.slice(0, 50),
    nodes: result,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmp = `${outPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(out));
  fs.renameSync(tmp, outPath);
  console.log(`✅ wrote ${outPath} (${out.count} 节点, ${(fs.statSync(outPath).size / 1024 / 1024).toFixed(2)} MB)`);
  console.log(`usage: prompt=${promptTokens}, completion=${completionTokens}, cost=$${costUsd.toFixed(6)}, failures=${failures.length}`);
  if (missing.length) console.log(resume ? `断点续跑剩余 ${missing.length} 条，可用 --resume 再跑` : `缺失 ${missing.length} 条`);
}

main().catch(e => { console.error(e?.stack || e); process.exit(1); });
