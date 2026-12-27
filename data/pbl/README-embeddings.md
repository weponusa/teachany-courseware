# PBL 课标向量索引

`node-embeddings.json` 供 PBL 向量召回使用（filter 之后、propose 之前）。

## 当前版本

- 模型：`qwen/qwen3-embedding-8b`（OpenRouter，512 维）
- 文本：与运行时 `_nodeEmbedText()` 同源（`textVersion: prod-nodeEmbedText-v2-uni-zh`）
- 覆盖：全部课标体系 K12 节点（cn / ap / cambridge / ib / us，G1-12，非外部、非大学节点），共 2487 个
- 版本：`version: 3`，向量保留 4 位小数，文件约 9 MB

## 大学层分片（按需加载）

`node-embeddings-university.json` 覆盖生产 `_isUniversityNode()` 判定的大学层候选池（cn、grade=0、非外部节点），共 7154 个，与大学/成人项目和「扩展全量图谱」的召回池一致；同样使用 `qwen/qwen3-embedding-8b` @512、`textVersion: prod-nodeEmbedText-v2-uni-zh`。

拆分原因：合并进主索引会让每个 K12 项目都要下载约 35 MB 索引。因此客户端只在**召回池真的含大学层节点**时请求该分片，校验 `model` / `dim` 与主索引一致、分片 `scope === university` 后合并到索引 Map；校验或请求失败时整片跳过，不与主索引或本地 hash 向量混算。两个索引均为 v3 并带 `scope`（`k12` / `university`），客户端只强制校验分片的 `scope`。

**物理分片（2026-12-27）**：大学层索引原始文件 26.18 MiB，超过 Cloudflare Pages 单文件 25 MiB 上限，会使整次 Pages 部署失败、线上静默停在旧版本。因此构建脚本在输出超过 20 MiB 时自动拆片：

- `node-embeddings-university.json` 只保留元数据清单（`model` / `dim` / `scope` / `textVersion` / `enrichment` / `count` / `shardCount` / `shards: [{ file, count }]`，`nodes: []`）
- `node-embeddings-university-1.json`（约 16 MiB，4369 节点）、`node-embeddings-university-2.json`（约 10.2 MiB，2785 节点）
- 客户端先取清单，再逐片请求并校验 `model` / `dim` / `scope`，**全部成功才一次性合并**进向量表；任一片 404 或元数据不符则整片放弃（不会只合并前几片造成半套向量）
- 构建脚本重跑会清理旧分片；无 `shards` 字段的单文件格式仍兼容
- 守护测试断言：清单无内联向量、每片 < 25 MiB、分片元数据一致、缺片/坏片不合并；发布脚本 `scripts/verify-root-pages.sh` 与 Pages 部署仍按静态文件处理

> 服务端 `functions/_lib/pbl-embeddings.js` 的 `PBL_EMBED_MODEL` / `PBL_EMBED_DIM`
> 必须与两个索引的 `model` / `dim` 完全一致。客户端发现查询模型或维度不匹配时会跳过向量通道，
> 不会把不同模型的向量做余弦比较。

## 大学层中文课程信息（课标信息加厚）

`university-enrichment.json` 是大学层节点的中文课程信息 overlay，由 `scripts/build-university-enrichment.mjs` 从 `data/knowledge-map-data.json` 的 `grade=0` 节点生成；`university-labels.json` 缓存 18 个学科、147 个领域的中文译名。每条节点包含：

- `definition_zh`：忠实于英文 `definition` 的中文描述（30–90 字）
- `subject_label` / `domain_label`：中文学科名与领域名
- `curriculum_points`：2–3 条中文课程学习要点（**不是**国家标准条款原文）
- `tags`：中文主题词或专业术语

`_applyUniversityEnrichment()` 在统一索引加载后按 ID 叠加，**只作用于 `_isUniversityNode()` 判定的节点**，不改原始英文 `definition`，也不动 K12 数据；overlay 缺失时静默降级。叠加后的字段同时进入：

1. `_nodeEmbedText()` → 大学层向量索引文本（中文描述、课程要点、学科/领域标签、主题词）
2. `_nodeSearchText()` → 关键词/词法召回
3. `_enrichCandidateForMatch()` → `definition` 用中文描述，`courseInfo` 单独承载课程要点/学科/领域/主题词
4. `formatCourseInfo()` → 渲染进 `match` / `propose-curriculum` / `validate-match` / `verify-relevance` / `review-curriculum` 各阶段提示词，避免被 `definition` 的 60/72/100 字截断吃掉
5. 大学/成人项目在 `propose-curriculum` / `validate-match` / `verify-relevance` / `review-curriculum` 中使用「专业课程覆盖」审核口径：课程要点与项目任务同领域即属直接支撑，不得按 K12 的「必须对应某一步具体操作」把专业基础课清空

生成与校验：

```bash
# 生成中文学科/领域标签 + 全量中文增强（支持断点续跑）
OPENROUTER_KEY=sk-... node scripts/build-university-enrichment.mjs --dry-run
OPENROUTER_KEY=sk-... node scripts/build-university-enrichment.mjs --resume --batch=10 --concurrency=8

# 同源重建大学层向量分片；覆盖度 <99% 时构建脚本会直接报错
OPENROUTER_KEY=sk-... node scripts/build-pbl-embeddings.mjs --scope=university
```

覆盖说明：`grade=0` 节点有 7154 个，其中 1 个是用户提交的空定义桩节点（`传染病的预防-预习自测`，`domain: user-submitted`），不生成中文增强；因此 overlay 为 7153 条，覆盖 7153/7154，向量分片仍覆盖全部 7154 个节点。

## 构建

```bash
# 正式构建：需 OPENROUTER_KEY 或 OPENROUTER_API_KEY
OPENROUTER_KEY=sk-... node scripts/build-pbl-embeddings.mjs                    # 主索引（K12）
OPENROUTER_KEY=sk-... node scripts/build-pbl-embeddings.mjs --scope=university # 大学层分片

# 试运行：只统计节点与文本长度，不调用 API、不写文件
node scripts/build-pbl-embeddings.mjs --dry-run
node scripts/build-pbl-embeddings.mjs --scope=university --dry-run

# 写入临时文件验证
OPENROUTER_KEY=sk-... node scripts/build-pbl-embeddings.mjs --out=/tmp/node-embeddings.json

# 离线兜底：本地 hash 向量（无需 API，精度较低，仅用于本地测试）
node scripts/build-pbl-embeddings.mjs --local
```

构建脚本直接加载生产 `pbl-path.js` 的统一索引与 `_nodeEmbedText()` / `_isUniversityNode()`，不再维护第二套节点收集逻辑。
API 任意批次失败会中止并报错，不会把 local hash 混入远端模型索引。

## K12 优先、大学可选（召回分层）

`PBLPathBuilder.K12_RECALL_PRIORITY` 统一控制召回与配额中的分层策略，纯 K12 池与纯大学池都不受影响：

- `universityRankPenalty: 0.85`：混合池（全量图谱、竞赛拓展、自由检索等同时含 K12 与大学节点）排序时，大学层节点相关性分数乘 0.85，需明显更相关才排在 K12 前；同分时 K12 在前。
- `universityCandidateShare: 0.35`：候选短名单 / 检索结果 / 召回融合结果里，大学层节点最多占 35%（上限至少 2 个名额）；K12 不足时剩余名额再回补给大学层节点。
- `universityMatchedShare: 0.4`：最终 matched（含复杂项目的 10 个配额）里大学层节点最多占 40%，`mandatory` 节点始终锁定不参与裁剪。
- 提示词层：候选同时含 K12 与大学节点时，`match` / `propose-curriculum` 追加「优先选 K12，大学层节点仅作可选补充且不超过所选 1/3」。
- 边界：明确大学/成人项目（`gradeLevel=university/adult` 或目标含「大学/成人」等）的候选池本身就是大学层（7154 个），不设比例上限，避免误伤专业项目；K12 项目池中仍完全不含大学节点。

实现位置：`_isUniversityLayerNode()`、`_applyK12FirstOrder()`、`_trimMatchedK12First()`，并应用于 `_rankRecallChannels()`、`_fuzzyMatchKnowledgeNodes()`、`_buildMatchCandidateList()`、`_llmMatchStage()`、`_finalizePBLGraph()`、`_filterMatchedForComplexProject()` 与 `_runCurriculumProposeValidatePipeline()`。回归见 `scripts/pbl-recall-precision.test.mjs` 的 3 个分层用例。

## 运行时

1. 统一索引加载后叠加 `university-enrichment.json` 中文课程信息（仅大学层节点）
2. 浏览器加载 `node-embeddings.json`（校验 `model` / `dim`）
3. 大学/成人项目或扩展全量图谱时，按需追加 `node-embeddings-university.json` 清单及其分片 `-1.json` / `-2.json`
4. 用蓝图 + 目标构造 query 文本
5. `local-hash-v1`：客户端即时算 query 向量；远端模型：调用 `POST /api/pbl/embed`，返回 `{ vector, dim, model }`
6. cosine top-K → 与关键词召回按统一 RRF 融合 → propose index 选配

## 升级

1. 修改 `functions/_lib/pbl-embeddings.js` 中的模型/维度常量
2. 运行 `scripts/build-pbl-embeddings.mjs` 与 `--scope=university` 重建两个索引（不可只换查询模型、不可只重建其中一个）
3. 运行 `node scripts/pbl-recall-precision.test.mjs`、`node scripts/pbl-embedding-guard.test.mjs`、`node scripts/pbl-vector-recall-test.mjs`
4. 同时部署函数与两个静态索引，并更新 `pbl.html` 中脚本缓存版本
