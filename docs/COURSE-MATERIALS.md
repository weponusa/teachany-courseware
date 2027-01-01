# 非中文课标与大学节点 · 课件制作素材层（Course Materials）

> 生成时间：2027-01-01 · 生成脚本：`scripts/build-course-materials.py` · 零外部 API 调用

## 1. 解决的问题

`data/trees/` 下的**国际课标节点（AP / IB / US CCSS / Cambridge，1,526 个）**与
**大学与工程进阶层节点（cn-unified，7,147 个）**原本只带身份字段与先修关系；
2026-08 做过一次 LLM 富集，中文讲稿、例题、易错点、诊断题散落在
`data/kp/<subject>/<id>.json` 的 `supplements.curriculum_md_raw`、
`deep_worked_example`、`errors`、`exercises`、`real_world` 等深层字段里，
做课件时需要人工拼装 6~10 个来源，且很难直接对齐中文课件资源。

本素材层把 **8,699 个非中文课标/大学节点**（含 26 个 other 扩展节点）重组为
「一个节点 = 一份可直接做课的素材包」，不动任何权威树、派生层或 KP 文件，
因此不影响 `validate-knowledge-layer.py` 的任何硬门禁。

## 2. 文件结构

```
data/course-materials/
├── manifest.json                       # 统计、分片清单、字段说明、用法
├── international/
│   ├── ap.json         (214 节点)
│   ├── cambridge.json  (502 节点)
│   ├── ib.json         (472 节点)
│   └── us.json         (338 节点)
├── university/
│   ├── advanced-math.json (1,382) / computer-science.json (1,013) / engineering.json (817) ...
│   └── 共 15 个学科域分片（每片 < 9MB，满足 Pages 25MiB 单文件门禁）
└── other.json          (26 节点)
```

每个 JSON 是 **`node_id → 素材对象`** 的字典，可 O(1) 查找。

## 3. 每个节点提供的字段

| 类别 | 字段 | 来源 |
| --- | --- | --- |
| 身份 | `id`, `name`, `name_en`, `curriculum`, `curriculum_label`, `stage`, `grade`, `subject`, `subject_label`, `domain`, `domain_label` | canonical + 大学中文增强标签 |
| 讲解内容 | `definition_zh`, `curriculum_points`, `core_concepts`, `worked_example` | 中文讲稿段落语义抽取 + `university-enrichment.json` |
| 教学设计 | `learning_objectives`, `course_outline`（5 节：问题锚点 / 概念讲解 / 互动探究 / 诊断练习 / 总结迁移） | 由真实核心概念、诊断题、真实情境生成，杜绝模板套话 |
| 评估 | `misconceptions`, `diagnostic_questions`（带答案与解析） | `kp.errors` / `kp.exercises` |
| 语义 | `skills`, `bloom_level`, `core_competencies` | 讲稿方法段 + 学科素养框架（与 CN overlay 口径一致） |
| 做课工具 | `interactive_resources` | 按学科推荐 PhET / GeoGebra / Desmos / 3Dmol / 引擎 / 代码沙箱等 |
| 中文复用 | `related_cn_nodes`（306 个国际节点） | `data/curriculum-equivalences.json` 中外课标等价映射 |
| 先修 | `prerequisite_names` | `nodes-metadata.json` |
| 溯源 | `source_material.kp_file`, `has_chinese_lecture`, `has_university_enrichment` | 便于核对 |
| 质量提示 | `content_review`（43 个节点） | 源课标要点与节点名历史错位，做课前需核对 |

## 4. 覆盖率

| 指标 | 数值 |
| --- | ---: |
| 素材节点总数 | **8,699**（国际 1,526 + 大学 7,147 + other 26） |
| 带 2026-08 中文讲稿 | 8,681 |
| 带真实诊断题 | 8,681 |
| 带大学层中文增强（definition_zh / 中文标签） | 7,157 |
| 关联中文课标节点（可复用中文交互课件） | 306 |
| 标记需核对内容一致性 | 43 |

## 5. 用法

```bash
cd teachany-courseware

# 取单个节点的完整做课素材
python3 scripts/get-course-material.py --id cs-quicksort

# 只取课程大纲 / 学习目标
python3 scripts/get-course-material.py --id bio-ib-dp-water --section course_outline

# 按中英文名称模糊搜索
python3 scripts/get-course-material.py --search "光合作用" --limit 10

# 查看分片与覆盖率统计
python3 scripts/get-course-material.py --stats
```

线上（push `main` 后随 `_site` 自动发布）：

```
https://www.teachany.cn/data/course-materials/manifest.json
https://www.teachany.cn/data/course-materials/international/ib.json
https://www.teachany.cn/data/course-materials/university/computer-science.json
```

给课件制作 Agent 的最短指令：
> 先 `get-course-material.py --id <node_id>` 取素材，按 `course_outline` 五节搭教学骨架，
> `core_concepts`/`definition_zh` 写讲解，`diagnostic_questions` 做即时反馈，
> `interactive_resources` 接真实互动，`related_cn_nodes` 复用已有中文课件。

## 6. 重新生成

```bash
python3 scripts/build-course-materials.py
```

幂等（除 `manifest.generated_at` 外结果一致）。若后续新增加密/国际/大学节点或重跑
KP 富集，重跑本脚本即可同步素材层。素材层不参与知识图谱门禁，
但按工程规范仍建议随后跑一次：

```bash
python3 scripts/build-knowledge-layer.py
python3 scripts/validate-knowledge-layer.py
node scripts/pbl-self-test.mjs
```
