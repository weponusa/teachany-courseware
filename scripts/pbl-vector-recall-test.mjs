#!/usr/bin/env node
/**
 * 本地向量召回烟测 — 不依赖 API / 浏览器
 * node scripts/pbl-vector-recall-test.mjs [--case=car-cost|fungus-dye]
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const CASE = process.argv.find(a => a.startsWith('--case='))?.split('=')[1] || 'car-cost';

function loadJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function walkTrees(dir, system, nodes) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkTrees(full, system, nodes);
    else if (ent.name.endsWith('.json') && ent.name !== '_template.json') {
      try {
        const tree = loadJson(full);
        const subject = tree.subject || 'unknown';
        for (const domain of tree.domains || []) {
          for (const n of domain.nodes || []) {
            nodes.push({
              id: n.id,
              name: n.name,
              curriculum_points: n.curriculum_points || [],
              subject,
              system,
              grade: n.grade || 0,
            });
          }
        }
      } catch { /* skip */ }
    }
  }
}

// 复用浏览器实现，禁止离线测试向线上请求嵌入。
const win = {};
new Function('window', 'fetch', fs.readFileSync(path.join(ROOT, 'assets/scripts/pbl-path.js'), 'utf8'))(
  win, async () => { throw new Error('offline test'); },
);
const builder = win.PBLPathBuilder;

const FIXTURES = {
  'car-cost': {
    goal: '探究新能源汽车与传统燃油汽车的成本效益分析',
    blueprint: {
      recommendedSchemeId: 'A',
      schemes: [{
        id: 'A',
        phases: [
          { phase: '需求调研', steps: ['家庭出行里程与充电条件', '预算与使用场景问卷'], knowledgeHints: ['统计', '调查', '数据收集'] },
          { phase: '对比指标', steps: ['油耗/电耗、保养、保险、残值'], knowledgeHints: ['百分数', '函数', '图表'] },
          { phase: '科学原理', steps: ['内燃机热效率与排放', '电机与电池基础'], knowledgeHints: ['热机', '能量转化', '环境'] },
          { phase: '全成本测算', steps: ['TCO 模型与假设', '五年用车成本对比'], knowledgeHints: ['统计', '运算', '论证'] },
          { phase: '购车建议', steps: ['方案比选与报告'], knowledgeHints: ['说明文', '论证', '决策'] },
        ],
      }],
    },
    expectAny: ['统计', '函数', '百分', '热', '环境', '调查', '说明', '图表', '数据'],
  },
  'fungus-dye': {
    goal: '利用食用菌菌丝体降解染料的对照实验研究',
    blueprint: {
      recommendedSchemeId: 'A',
      schemes: [{
        id: 'A',
        phases: [
          { phase: '问题界定', steps: ['染料污染背景', '菌丝体降解假说'], knowledgeHints: ['环境', '生态'] },
          { phase: '实验设计', steps: ['对照组设置', '变量控制', '重复次数'], knowledgeHints: ['对照实验', '变量', '科学探究'] },
          { phase: '数据采集', steps: ['降解率测定', '记录表设计'], knowledgeHints: ['数据', '图表', '百分'] },
          { phase: '分析与结论', steps: ['误差讨论', '结论与建议'], knowledgeHints: ['论证', '生物', '化学'] },
        ],
      }],
    },
    expectAny: ['实验', '对照', '生物', '化学', '环境', '数据', '探究', '生态'],
  },
};

const fixture = FIXTURES[CASE];
if (!fixture) {
  console.error('Unknown case:', CASE);
  process.exit(1);
}

const emb = loadJson(path.join(ROOT, 'data/pbl/node-embeddings.json'));
const map = new Map((emb.nodes || []).map(({ id, e }) => [id, e]));
const dim = emb.dim || 512;

const allNodes = [];
walkTrees(path.join(ROOT, 'data/trees/cn'), 'cn', allNodes);
const pool = allNodes.filter(n => n.grade >= 7 && n.grade <= 12);

builder.unifiedIndex = new Map(allNodes.map(n => [n.id, n]));
builder._embeddingsLoaded = true;
builder.pblEmbedDim = dim;
builder.pblEmbeddingsMap = map;
builder.pblEmbedModel = emb.model;
const blueprint = builder._deriveBlueprintKnowledgeSeeds(fixture.goal, fixture.blueprint);
const query = builder._buildVectorQuery(fixture.goal, blueprint);
// 真实索引自检：同一节点的向量用于查询时应命中自身（允许同向量并列）。
const probe = pool.find(n => map.get(n.id)?.length === dim);
if (!probe) throw new Error('索引没有与课标池对应的向量');
const probeBuilder = Object.create(builder);
probeBuilder._embedPBLQuery = async () => map.get(probe.id);
if (emb.model !== 'local-hash-v1') {
  const found = await probeBuilder._retrieveByVectorSimilarity(pool, fixture.goal, blueprint, pool.length);
  const self = found.find(n => n.id === probe.id);
  if (!self || self._vectorScore < 0.9999 || found[0]._vectorScore - self._vectorScore > 1e-6) {
    throw new Error('预计算向量自检失败');
  }
  // 不能把本地哈希查询与线上模型向量做余弦比较，即使两者恰好同维。
  builder.pblEmbedModel = 'local-hash-v1';
  builder.pblEmbeddingsMap = new Map(pool.map(n => [n.id, builder._localHashEmbed(builder._nodeEmbedText(n), dim)]));
}
const top = (await builder._retrieveByVectorSimilarity(pool, fixture.goal, blueprint, 20))
  .map(n => ({ ...n, score: n._vectorScore }));

console.log(`\n=== 向量召回烟测: ${CASE} ===`);
console.log(`预计算索引: ${map.size} 节点, model=${emb.model}; 离线项目检索: ${builder.pblEmbedModel}, pool=${pool.length}`);
console.log(`Query 片段: ${query.slice(0, 120)}…\n`);
console.log('Top 20:');
top.forEach((n, i) => {
  console.log(`  ${String(i + 1).padStart(2)}. [${n.subject} G${n.grade}] ${n.name} (${(n.score * 100).toFixed(1)}%)`);
});

const hit = top.some(n => fixture.expectAny.some(k => n.name.includes(k)));
console.log(`\n期望关键词命中 top20: ${hit ? '✅' : '❌'}`);
process.exit(hit ? 0 : 1);
