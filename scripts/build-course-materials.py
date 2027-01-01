#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
为「非中文课标节点（国际课标 AP/IB/US/Cambridge/other）」与「大学/工程进阶层节点」
生成可直接用于课件制作的结构化课程素材层 data/course-materials/。

数据来源（全部本地，零外部 API）：
  data/knowledge-map-data.json          canonical 节点身份与体系
  data/nodes-metadata.json              先修关系
  data/kp/**/<id>.json                  2026-08 LLM 富集的中文讲稿、例题、易错点、诊断题、真实情境
  data/pbl/university-enrichment.json   大学层中文增强（definition_zh / 中文标签 / 课标要点 / tags）
  data/curriculum-equivalences.json     中外课标等价映射（用于复用中文高质量课件）
  data/node-enrichment-overlay.json     CN 四层语义口径（Bloom / 核心素养口径对齐）

输出（不改动任何权威树、派生层或 KP 文件）：
  data/course-materials/manifest.json
  data/course-materials/international/<curriculum>.json
  data/course-materials/university/<subject>.json
  data/course-materials/other.json

幂等：重复运行结果一致（不含随机与时间戳字段，manifest 除外）。
"""
from __future__ import annotations

import json
import re
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
D = ROOT / "data"
OUT = D / "course-materials"

# 学科 → 中文标签 / 推荐交互工具 / 核心素养 / 典型技能动词
SUBJECT_PROFILE = {
    "math": ("数学", ["Desmos 图形计算器", "GeoGebra", "function-lab 函数图像引擎"], ["数学抽象", "逻辑推理", "数学建模", "直观想象", "数学运算"]),
    "advanced-math": ("高等数学", ["Desmos 图形计算器", "GeoGebra 3D", "Jupyter/符号计算沙箱"], ["数学抽象", "逻辑推理", "数学建模", "严谨证明"]),
    "physics": ("物理", ["PhET 交互仿真", "GeoGebra", "Tracker 视频分析"], ["物理观念", "科学思维", "科学探究", "科学态度与责任"]),
    "advanced-physics": ("高等物理", ["PhET 交互仿真", "Python 数值仿真", "3Dmol.js"], ["物理建模", "科学思维", "定量分析", "实验验证"]),
    "chemistry": ("化学", ["PhET 交互仿真", "equilibrium-lab 化学平衡引擎", "3Dmol.js 分子结构"], ["宏观辨识与微观探析", "变化观念与平衡思想", "证据推理与模型认知", "科学探究"]),
    "advanced-chemistry": ("高等化学", ["3Dmol.js 分子结构", "equilibrium-lab 化学平衡引擎", "Python 动力学仿真"], ["微观机理", "证据推理", "定量计算", "实验设计"]),
    "biology": ("生物", ["3Dmol.js 分子结构", "PhET 交互仿真", "细胞/生态观察记录表"], ["生命观念", "科学思维", "探究实践", "态度责任"]),
    "advanced-biology": ("高等生物学", ["3Dmol.js 分子结构", "序列/通路可视化", "实验数据拟合沙箱"], ["结构与功能观", "系统思维", "实验证据推理", "定量建模"]),
    "computer-science": ("计算机科学", ["在线代码沙箱", "算法可视化", "circuit-lab 电路探究引擎"], ["计算思维", "抽象与建模", "算法设计", "系统评估"]),
    "engineering": ("工程", ["circuit-lab 电路探究引擎", "Tinkercad/3D 设计", "传感器数据采集"], ["工程思维", "系统设计", "权衡优化", "测试迭代"]),
    "civil-engineering": ("土木工程", ["结构受力仿真", "GeoGebra", "CAD 绘图沙箱"], ["结构分析", "工程建模", "安全与可靠性", "规范意识"]),
    "chemical-engineering": ("化学工程", ["物料衡算沙箱", "equilibrium-lab 引擎", "流程框图工具"], ["过程思维", "物料能量衡算", "系统优化", "安全伦理"]),
    "aerospace-engineering": ("航空航天工程", ["轨道/飞行仿真", "GeoGebra 3D", "Python 数值仿真"], ["系统建模", "力学分析", "设计权衡", "可靠性"]),
    "agricultural-engineering": ("农业工程", ["传感数据可视化", "生长模型沙箱", "环境监测表"], ["系统思维", "可持续设计", "数据驱动决策"]),
    "hydraulic-engineering": ("水利工程", ["水文数据可视化", "流体仿真", "GeoGebra"], ["水力建模", "系统分析", "风险管理"]),
    "naval-engineering": ("船舶与海洋工程", ["浮体稳性仿真", "流体仿真", "CAD 绘图沙箱"], ["结构力学", "流体分析", "系统设计"]),
    "nuclear-engineering": ("核工程", ["衰变/扩散仿真", "Python 数值仿真", "屏蔽计算表"], ["核过程建模", "安全分析", "定量计算"]),
    "earth-space": ("地球与空间科学", ["天体/轨道仿真", "GIS 地图工具", "气候数据可视化"], ["时空观念", "系统思维", "数据证据推理"]),
    "formal-sciences": ("形式科学", ["逻辑真值表工具", "自动机/图灵机模拟", "证明辅助沙箱"], ["形式化抽象", "逻辑推理", "可计算性思维"]),
    "economics": ("经济学", ["数据图表沙箱", "供需曲线交互", "成本收益测算表"], ["经济思维", "数据解读", "决策权衡"]),
    "english": ("英语", ["TTS 语音跟读", "语篇标注工具", "角色扮演任务卡"], ["语言能力", "文化意识", "思维品质", "学习能力"]),
    "ela": ("英语语言艺术", ["TTS 语音跟读", "语篇标注工具", "写作工作坊"], ["文本细读", "论证表达", "文化理解"]),
    "history": ("历史", ["时空地图", "史料卡片分拣", "时间轴工具"], ["时空观念", "史料实证", "历史解释", "家国情怀"]),
    "humanities": ("人文学科", ["时空地图", "史料卡片分拣", "观点辩论板"], ["文化理解", "证据推理", "多视角分析"]),
    "politics": ("政治与法治", ["案例辨析卡", "制度流程图", "公共议题辩论板"], ["政治认同", "法治意识", "科学精神", "公共参与"]),
    "psychology": ("心理学", ["情绪/认知量表", "行为观察记录表", "情境决策卡"], ["自我认知", "科学思维", "实证意识"]),
    "science": ("科学", ["PhET 交互仿真", "观察记录表", "校园测量工具"], ["科学观念", "探究实践", "证据推理"]),
    "inquiry": ("探究", ["观察记录表", "问题墙", "项目画布"], ["提出问题", "证据收集", "协作探究", "反思迁移"]),
    "cs": ("计算机科学", ["在线代码沙箱", "算法可视化", "流程图工具"], ["计算思维", "算法设计", "系统评估"]),
    "design": ("设计", ["Tinkercad/3D 设计", "设计画布", "原型迭代看板"], ["设计思维", "创意实践", "迭代优化"]),
    "art": ("艺术", ["数字画布", "音频编排工具", "作品鉴赏画廊"], ["审美感知", "艺术表现", "创意实践", "文化理解"]),
    "pe": ("体育", ["动作分解视频", "心率/体能记录表", "战术板"], ["运动能力", "健康行为", "体育品德"]),
    "tok": ("知识论", ["观点辩论板", "知识问题墙", "论证结构图"], ["批判性思维", "元认知", "多视角论证"]),
    "cas": ("创造·行动·服务", ["项目画布", "反思日志", "成果展板"], ["项目策划", "社会参与", "反思性学习"]),
    "ee": ("专题论文", ["文献卡片", "论证结构图", "数据图表沙箱"], ["独立研究", "学术写作", "证据评估"]),
    "other": ("综合扩展", ["项目画布", "互动测验", "成果展板"], ["跨学科综合", "自主探究", "迁移应用"]),
    "cross": ("跨学科", ["项目画布", "数据图表沙箱", "互动测验"], ["跨学科综合", "问题拆解", "协作探究"]),
    "pe-health": ("体育与健康", ["动作分解视频", "心率/体能记录表", "战术板"], ["运动能力", "健康行为", "体育品德"]),
}

CURRICULUM_LABEL = {
    "ap": "AP（美国大学先修）", "ib": "IB（国际文凭）", "us": "US CCSS（美国共同核心）",
    "cambridge": "Cambridge（剑桥国际）", "other": "其他知识", "cn-unified": "大学与工程进阶层",
}

# 同学科族才允许借用课标要点，避免「货币与银行」借到「ATP 能量货币合成」这类伪匹配
SUBJECT_FAMILY = {
    "math": "math", "advanced-math": "math",
    "physics": "physics", "advanced-physics": "physics",
    "chemistry": "chemistry", "advanced-chemistry": "chemistry",
    "biology": "biology", "advanced-biology": "biology",
    "earth-space": "physics", "engineering": "engineering",
    "computer-science": "cs", "cs": "cs", "formal-sciences": "cs",
    "economics": "economics", "history": "history", "humanities": "history",
    "english": "english", "ela": "english", "politics": "politics",
}


def load_authoring_pool() -> list[dict]:
    """全图真实课标要点池（cn/ 权威树 + 大学中文增强），供错位节点做同主题做课主线。"""
    pool = []
    for fp in sorted((D / "trees" / "cn").rglob("*.json")):
        if fp.name.startswith("_"):
            continue
        data = j(fp, {})
        if not isinstance(data, dict):
            continue
        for dom in data.get("domains") or []:
            for n in dom.get("nodes") or []:
                pts = [clean(p, 200) for p in (n.get("curriculum_points") or []) if clean(p)]
                if n.get("id") and pts:
                    pool.append({"id": n["id"], "name": n.get("name") or "",
                                 "subject": data.get("subject") or "", "points": pts[:3]})
    enr = j(D / "pbl/university-enrichment.json", {}).get("nodes") or {}
    km = j(D / "knowledge-map-data.json", {})
    by_id = {n["id"]: n for n in (km.get("nodes") or [])}
    for nid, e in enr.items():
        pts = [clean(p, 200) for p in (e.get("curriculum_points") or []) if clean(p)]
        n = by_id.get(nid) or {}
        if pts:
            pool.append({"id": nid, "name": n.get("name") or nid,
                         "subject": n.get("subject") or "", "points": pts[:3]})
    return pool


def find_authoring_points(mat: dict, pool: list[dict]) -> dict | None:
    """高阈值 + 同学科族的同主题要点借用。"""
    nb, nbe = cjk_bigrams(mat["name"]), en_tokens(mat.get("name_en")) | en_tokens(mat["name"])
    fam = SUBJECT_FAMILY.get(mat["subject"])
    best, best_sc = None, 0.0
    for p in pool:
        if not fam or SUBJECT_FAMILY.get(p["subject"]) != fam:
            continue
        pb, pbe = cjk_bigrams(p["name"]), en_tokens(p["name"])
        sc = max(overlap_ratio(nb, pb), overlap_ratio(nbe, pbe))
        if sc > best_sc:
            best, best_sc = p, sc
    if best and best_sc >= 0.75:
        return {"source_id": best["id"], "source_name": best["name"],
                "score": round(best_sc, 3), "points": best["points"]}
    return None

BLOOM_VERBS = {
    1: "准确复述", 2: "解释", 3: "运用", 4: "分析比较", 5: "评估论证", 6: "设计创造",
}


def j(p: Path, default=None):
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except Exception:
        return default


def clean(s, limit=220):
    s = re.sub(r"^#+\s*", "", str(s or ""))
    s = re.sub(r"\*\*|\*|`|^[0-9]+[.、)]\s*|^\s*[-•]\s*", "", s)
    s = re.sub(r"\s+", " ", s).strip(" ；;。:：、")
    return s[:limit]


def split_sections(md: str) -> dict[str, list[str]]:
    """把 2026-08 LLM 中文讲稿按 ### 小节拆成真实要点列表。"""
    out: dict[str, list[str]] = defaultdict(list)
    cur = "概述"
    for line in str(md or "").splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("###") or s.startswith("##"):
            cur = clean(s, 40)
            continue
        c = clean(s)
        if len(c) >= 6:
            out[cur].append(c)
    return out


def pick_sections(sections: dict[str, list[str]], keywords: tuple[str, ...]) -> list[str]:
    res = []
    for k, rows in sections.items():
        if any(w in k for w in keywords):
            for r in rows:
                if r not in res:
                    res.append(r)
    return res


def cjk_bigrams(s: str) -> set[str]:
    t = re.sub(r"[^\u4e00-\u9fa5A-Za-z]", "", str(s or "").lower())
    return {t[i:i + 2] for i in range(len(t) - 1)} if len(t) >= 2 else set()


def en_tokens(s: str) -> set[str]:
    stop = {"the", "and", "for", "with", "from", "students", "should", "understand", "describe", "definition"}
    return {w for w in re.findall(r"[a-z]{3,}", str(s or "").lower()) if w not in stop}


def overlap_ratio(a: set[str], b: set[str]) -> float:
    return len(a & b) / min(len(a), len(b)) if a and b else 0.0


def content_consistency(name: str, name_en: str, md: str, points: list[str]) -> dict:
    """中英文术语三向互证，只在「要点、讲稿、节点名三者互相都不搭」时判为内容错位。

    避免两类历史误报：
      - 机翻中文名（场扩展/根检验）与规范中文讲稿（域扩张/Root Test）字面不同；
      - 国际课标一条 syllabus 条款（SL 1.5 / 2.7 PED）被多个主题节点合法共享。
    """
    if not md:
        return {"review_needed": False, "reason": ""}
    ptxt = " ".join(points[:2])
    head = clean(" ".join(str(md or "").splitlines()[:12]), 600)
    nb, nbe = cjk_bigrams(name), en_tokens(name_en) | en_tokens(name)
    pb_zh, pb_en = cjk_bigrams(ptxt), en_tokens(ptxt)
    hb_zh, hb_en = cjk_bigrams(head), en_tokens(head)
    # 信号 1：讲稿 ↔ 课标要点；信号 2：讲稿 ↔ 节点身份；信号 3：要点 ↔ 节点身份
    s1 = max(overlap_ratio(pb_zh, hb_zh), overlap_ratio(pb_en, hb_en))
    s2 = max(overlap_ratio(nb, hb_zh), overlap_ratio(nbe, hb_en))
    s3 = max(overlap_ratio(nb, pb_zh), overlap_ratio(nbe, pb_en))
    best = max(s1, s2, s3)
    if s1 >= 0.12 or s2 >= 0.12:
        # 讲稿与要点或节点身份至少一方自洽 → 内容可用
        # 例外：带编号的英文 syllabus 条款与节点名完全不搭、且讲稿正是按该条款写的
        # （如 PED 条款挂到「货币与银行」），属于真实的历史错位，需人工核对。
        zh_ratio = len(re.findall(r"[\u4e00-\u9fa5]", ptxt)) / max(1, len(ptxt))
        numbered = zh_ratio < 0.15 and bool(
            re.search(r"\b\d+\.\d+|\b[A-Z]{1,3}\d|HSA-|HSG-|C\d\.\d|A\d\.\d", ptxt))
        if s1 >= 0.12 and s3 < 0.12 and numbered:
            return {"review_needed": True,
                    "reason": "带编号 syllabus 条款与节点主题不符，且中文讲稿按该错位条款生成；做课前需核对课标原文",
                    "misassigned_points": True,
                    "signals": {"lecture_vs_points": round(s1, 3), "lecture_vs_name": round(s2, 3),
                                "points_vs_name": round(s3, 3)}}
        return {"review_needed": False, "reason": ""}
    if s3 >= 0.12:
        # 要点与节点名一致，但讲稿两侧都对不上 → 2026-08 讲稿按旧错位要点生成
        return {"review_needed": True, "reason": "中文讲稿按旧错位要点生成，做课时请以 curriculum_points 为准，讲稿仅供术语参考",
                "lecture_mismatch": True,
                "signals": {"lecture_vs_points": round(s1, 3), "lecture_vs_name": round(s2, 3),
                            "points_vs_name": round(s3, 3)}}
    return {
        "review_needed": True,
        "reason": "课标要点、中文讲稿与节点名三者术语均不匹配，制作课件前需人工核对",
        "signals": {"lecture_vs_points": round(s1, 3), "lecture_vs_name": round(s2, 3),
                    "points_vs_name": round(s3, 3)},
    }


def derive_bloom(name: str, points: list[str], grade: int, subject: str) -> dict:
    blob = name + " " + " ".join(points or [])
    if re.search(r"设计|创作|优化|发明|构建|综合|论文|项目|capstone|project|design", blob, re.I):
        lvl = 6
    elif re.search(r"评价|评估|辨析|论证|批判|比较|鉴赏|权衡|论证|evaluate|critique", blob, re.I):
        lvl = 5
    elif re.search(r"分析|探究|推导|归纳|演绎|建模|机理|机制|analyze|derive", blob, re.I):
        lvl = 4
    elif re.search(r"应用|运用|计算|求解|测量|绘制|操作|实现|implement|apply|calculate", blob, re.I):
        lvl = 3
    elif grade and grade <= 6:
        lvl = 2
    else:
        lvl = 3 if grade and grade < 11 else 4
    label = {1: "记忆", 2: "理解", 3: "应用", 4: "分析", 5: "评价", 6: "创造"}[lvl]
    return {"level": lvl, "label": label}


def concept_label(c: str) -> str:
    """从『基准值（Pivot）：……』这类要点里抽取短概念名作为目标宾语。"""
    m = re.match(r"^([^：:]{2,32})[：:]", str(c or ""))
    if m:
        return clean(m.group(1), 32)
    # 「细胞周期指细胞从……」「X 是……」句式：取判断词之前的主语
    m2 = re.match(r"^(.{2,32}?)(?:指|是|表示|描述|意味着|为)", str(c or ""))
    if m2:
        return clean(m2.group(1), 32)
    return clean(c, 40)


def point_label(p: str) -> str:
    """从带编号的英文 syllabus 要点里抽出主题短语做学习目标宾语。"""
    s = str(p or "").strip()
    s = re.sub(r"^[A-Z]{0,3}\d+(?:[.\-]\d+)*[—\-\s:]+", "", s)
    s = s.split("\n")[0]
    s = re.split(r"(?<=[a-z])\.\s|;", s)[0]
    # 去掉 syllabus 引导语（"Students should understand ..." 不是概念名）
    s = re.split(r"\b(Students should|Candidates should|Students will|Learning outcomes|"
                 r"Topic Guidance|Content Guidance|Describe |State |Explain |Understand )", s)[0]
    return clean(s, 48)


def derive_objectives(name: str, concepts: list[str], bloom: dict,
                      diagnostic: list[dict], real_world: list[str]) -> list[str]:
    """从真实核心概念、诊断题与真实情境生成可验收学习目标，杜绝模板套话。"""
    verb = BLOOM_VERBS[bloom["level"]]
    generic = ("course outlined", "science practices", "students should", "topic guidance",
               "framework embraces", "content coverage")
    labels = []
    for c in concepts[:4]:
        lab = concept_label(c)
        if lab and not any(g in lab.lower() for g in generic):
            labels.append(lab)
    objs = []
    if labels:
        objs.append(f"能{verb}「{labels[0]}」的成立条件，并用一个具体例子说明")
    if len(labels) >= 2:
        objs.append(f"能辨析「{labels[0]}」与「{labels[1]}」的区别与联系")
    if diagnostic and diagnostic[0].get("stem"):
        objs.append(f"能独立完成「{clean(diagnostic[0]['stem'], 80)}」并解释推理过程")
    if real_world:
        objs.append(f"能在「{clean(real_world[0], 60)}」情境中迁移应用「{name}」")
    if not objs:
        objs.append(f"能结合真实情境说明「{name}」的核心含义与常见误用")
    return objs[:4]


def derive_course_outline(name: str, mat: dict) -> list[dict]:
    rw = mat["real_world_scenarios"]
    cp = mat["core_concepts"]
    pts = mat["curriculum_points"]
    mis = mat["misconceptions"]
    qs = mat["diagnostic_questions"]
    tools = mat["interactive_resources"]
    we = mat.get("worked_example") or {}
    rel = mat["related_cn_nodes"]

    anchor = rw[0] if rw else (we.get("stem") or f"围绕「{name}」提出一个可验证的真实问题")
    # 已重新对齐的要点 / 做课主线要点为讲解依据，绝不让历史错位讲稿进入讲解节
    if mat.get("authoring_points"):
        concept_source = mat["authoring_points"]["points"][:2]
    elif mat.get("points_alignment"):
        concept_source = pts[:2] or [mat["definition_zh"]]
    # 通用 syllabus 框架文字不适合做讲解主线，优先用讲稿提炼的具体概念要点
    elif mat.get("supporting_points"):
        concept_source = mat["supporting_points"]
    elif pts and ("course outlined" in str(pts[0]).lower() or "science practices are central" in str(pts[0]).lower()):
        concept_source = [mat["definition_zh"]] or cp[:2]
    else:
        concept_source = cp[:2] or pts[:2] or [mat["definition_zh"]]
    concept = "；".join(concept_source[:2])[:220]
    interact = (tools[0] if tools else "小组探究任务单")
    interact_detail = (mis[0].get("cue") if mis else f"辨析「{name}」的典型边界条件")
    quiz = "；".join(q.get("stem", "") for q in qs[:2] if q.get("stem"))[:220] or f"完成一道关于「{name}」的诊断题并核对解析"
    transfer = rw[1] if len(rw) > 1 else (rw[0] if rw else f"把「{name}」迁移到一个新的真实场景")
    if rel:
        transfer += f"；可复用中文课件节点「{rel[0]['cn_name']}」的交互资源"

    return [
        {"section": "问题锚点", "focus": anchor, "activity": "呈现真实任务/现象，学生先尝试并暴露直觉误区"},
        {"section": "概念讲解", "focus": concept, "activity": "结合中文定义与关键性质逐层拆解，穿插即时提问"},
        {"section": "互动探究", "focus": clean(interact_detail, 180), "activity": f"使用 {interact} 做可操作验证，记录观察结果"},
        {"section": "诊断练习", "focus": quiz, "activity": "即时反馈 + 错题归因（对照易错点清单）"},
        {"section": "总结迁移", "focus": clean(transfer, 200), "activity": "输出阶段成果物（报告/模型/方案），同伴互评"},
    ]


def main() -> int:
    km = j(D / "knowledge-map-data.json", {})
    nodes = {n["id"]: n for n in km.get("nodes") or []}
    meta = {n["id"]: n for n in j(D / "nodes-metadata.json", {}).get("nodes") or []}
    cn_ids = set()
    trees = defaultdict(dict)
    for fp in sorted((D / "trees" / "cn").rglob("*.json")):
        if fp.name.startswith("_"):
            continue
        data = j(fp, {})
        if not isinstance(data, dict):
            continue
        for dom in data.get("domains") or []:
            for n in dom.get("nodes") or []:
                if n.get("id"):
                    cn_ids.add(n["id"])
                    trees[str(fp.relative_to(D / "trees" / "cn").parts[0])][n["id"]] = n
    # Additional tree node metadata for non-CN nodes (curriculum_points, tags, definition)
    tree_nodes = {}
    for fp in sorted((D / "trees").rglob("*.json")):
        rel = str(fp.relative_to(D / "trees"))
        if rel.startswith("cn/") or fp.name.startswith("_"):
            continue
        data = j(fp, {})
        if not isinstance(data, dict):
            continue
        for dom in data.get("domains") or []:
            for n in dom.get("nodes") or []:
                if n.get("id"):
                    tree_nodes[n["id"]] = (rel, dom.get("name") or dom.get("id") or "", n)

    kp_index = {}
    for fp in (D / "kp").rglob("*.json"):
        # _backups/ 下是历史富集快照，字段薄且会覆盖正式 KP；只认正式目录
        if "_backups" in fp.parts:
            continue
        kp_index[fp.stem] = fp

    enrich = j(D / "pbl/university-enrichment.json", {}).get("nodes") or {}
    eq = j(D / "curriculum-equivalences.json", {}).get("equivalences") or []
    eq_by_intl = defaultdict(list)
    for e in eq:
        eq_by_intl[e["intl_id"]].append({"cn_id": e["cn_id"], "cn_name": e["cn_name"], "relation": e["relation"]})

    noncn = [n for nid, n in nodes.items() if nid not in cn_ids]
    authoring_pool = load_authoring_pool()
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "international").mkdir(exist_ok=True)
    (OUT / "university").mkdir(exist_ok=True)

    groups: dict[str, dict[str, dict]] = defaultdict(dict)
    stats = Counter()

    for n in sorted(noncn, key=lambda x: x["id"]):
        nid = n["id"]
        name = n.get("name") or nid
        name_en = n.get("name_en") or ""
        subj = n.get("subject") or "other"
        cur = n.get("curriculum") or "other"
        stage = n.get("stage") or "university"
        grade = int(n.get("grade") or 0)
        tup = tree_nodes.get(nid)
        tnode = tup[2] if tup else {}
        dom_label = tup[1] if tup else (n.get("domain") or "")
        kp = j(kp_index[nid], {}) if nid in kp_index else {}
        supp = kp.get("supplements") or {}
        md = supp.get("curriculum_md_raw") or ""
        sections = split_sections(md)
        en = enrich.get(nid) or {}

        label, tools, comps = SUBJECT_PROFILE.get(subj, (subj, ["互动测验", "项目画布"], ["学科核心概念", "证据推理", "迁移应用"]))

        # ── 中文定义 ──
        definition_zh = en.get("definition_zh") or ""
        if not definition_zh:
            concept_sec = pick_sections(sections, ("核心概念", "定义", "概述", "简介"))
            overview = sections.get("概述") or []
            # ## 标题后的首段通常是「XX 是……」的定义句，优先于任意小节首行
            md_title_line = next((clean(l, 120) for l in str(md or "").splitlines() if l.strip().startswith("## ")), "")
            candidates = ([md_title_line] if md_title_line and "是" in md_title_line else []) + (concept_sec or overview)
            definition_zh = clean((candidates or [f"{name}：{tnode.get('definition') or name_en or name}"])[0], 240)
        if not definition_zh:
            definition_zh = clean(tnode.get("definition") or name, 240)

        # ── 课标要点 ──
        # 国际课标树 2027-01 已做 syllabus 片段重新对齐，以对齐后的树要点为最高优先；
        # 大学层用中文增强要点。KP 里的旧要点可能是错位富集时的残留，仅兜底。
        raw_points = (tnode.get("curriculum_points") or en.get("curriculum_points") or
                      kp.get("curriculum_points") or [])
        points = [clean(p, 240) for p in raw_points if clean(p)]
        if not points:
            points = [clean(definition_zh, 200)]

        # ── 核心概念（从中文讲稿真实段落抽取）──
        core = pick_sections(sections, ("核心概念", "关键性质", "方法", "原理", "性质"))[:5]
        if not core:
            core = [clean(x, 100) for x in (en.get("tags") or tnode.get("tags") or [])[:4] if clean(x)]
        if not core:
            core = [clean(p, 100) for p in points[:3]]

        # ── 关联技能 ──
        skill_rows = pick_sections(sections, ("应用", "示例", "方法", "步骤", "示例"))
        skills = [clean(s, 100) for s in skill_rows[:3] if clean(s)]
        for q in (kp.get("exercises") or [])[:2]:
            stem = clean(q.get("stem"), 90)
            if stem and stem not in skills:
                skills.append(f"完成诊断任务：{stem}")
        skills = skills[:4] or [f"运用「{name}」解决真实情境问题"]

        # ── 易错点 / 诊断题 / 真实情境 /  worked example ──
        misconceptions = [
            {"cue": clean(e.get("description"), 200), "type": e.get("type") or "conceptual"}
            for e in (kp.get("errors") or [])[:3] if clean(e.get("description"))
        ]
        diagnostic = [
            {"stem": clean(q.get("stem"), 240), "answer": clean(q.get("answer"), 240),
             "explain": clean(q.get("explain") or q.get("explanation"), 240), "type": q.get("type") or "concept"}
            for q in (kp.get("exercises") or [])[:3] if clean(q.get("stem"))
        ]
        real_world = [clean(x, 160) for x in (supp.get("real_world") or kp.get("real_world") or []) if clean(x)][:3]
        if not real_world:
            real_world = [f"在{label}真实项目中识别并应用「{name}」"]
        worked = supp.get("deep_worked_example") or {}

        bloom = derive_bloom(name + " " + name_en, points, grade, subj)
        aligned_info = tnode.get("points_alignment") or tnode.get("cross_file_alignment")
        if aligned_info:
            obj_concepts = [point_label(p) for p in points[:3] if point_label(p)]
        elif points and ("course outlined" in str(points[0]).lower() or "science practices are central" in str(points[0]).lower()):
            obj_concepts = [clean(definition_zh, 48)] + [concept_label(c) for c in core[:2]]
        else:
            obj_concepts = core
        objectives = derive_objectives(name, obj_concepts, bloom, diagnostic, real_world)

        # ── 中文等价节点（复用中文高质量课件）──
        rel = eq_by_intl.get(nid, [])[:3]

        # ── 先修中文名 ──
        pre_names = []
        for pid in (meta.get(nid, {}).get("prerequisites") or [])[:5]:
            pn = nodes.get(pid, {}).get("name") or ""
            if pn:
                pre_names.append({"id": pid, "name": pn})

        mat = {
            "id": nid,
            "name": name,
            "name_en": name_en,
            "curriculum": cur,
            "curriculum_label": CURRICULUM_LABEL.get(cur, cur),
            "stage": stage,
            "grade": grade,
            "subject": subj,
            "subject_label": en.get("subject_label") or label,
            "domain": n.get("domain") or "",
            "domain_label": en.get("domain_label") or dom_label,
            "definition_zh": definition_zh,
            "curriculum_points": points[:4],
            "core_concepts": core[:5],
            "skills": skills,
            "bloom_level": bloom,
            "core_competencies": comps,
            "learning_objectives": objectives,
            "worked_example": {"stem": clean(worked.get("stem"), 200), "solution_outline": clean(worked.get("solution_outline"), 200)} if worked else {},
            "misconceptions": misconceptions,
            "diagnostic_questions": diagnostic,
            "real_world_scenarios": real_world,
            "interactive_resources": tools,
            "related_cn_nodes": rel,
            "prerequisite_names": pre_names,
            "source_material": {
                "kp_file": str(kp_index[nid].relative_to(ROOT)) if nid in kp_index else None,
                "has_chinese_lecture": bool(md),
                "has_university_enrichment": bool(en),
            },
        }
        if aligned_info:
            mat["points_alignment"] = {"method": aligned_info.get("method"),
                                       "score_after": aligned_info.get("score_after"),
                                       "source_curricula": aligned_info.get("source_curricula"),
                                       "source": "authoritative tree syllabus re-alignment 2027-01-01",
                                       "note": "课标要点已重新对齐，制作课件请以 curriculum_points 为主线；2026-08 中文讲稿仅作术语与例题参考"}
            stats["with_aligned_points"] += 1

        # 通用课程框架文字（一条 syllabus 导言被多节点共享）信息量不足，
        # 从中文讲稿提炼 2-3 条具体概念要点作为做课支撑，不改动权威要点本身。
        if tup and tup[0].split("/")[0] in ("ap", "ib", "us", "cambridge") and not aligned_info:
            generic = len(points) and len(str(points[0])) > 60 and (
                "students should" in str(points[0]).lower()
                or "course outlined" in str(points[0]).lower()
                or "topic guidance" in str(points[0]).lower()
                or "learning outcomes" in str(points[0]).lower()
            )
            if generic:
                supporting = [clean(s, 160) for s in pick_sections(sections, ("核心概念", "关键性质", "方法", "原理"))[:3]]
                if supporting:
                    mat["supporting_points"] = supporting
                    stats["with_supporting_points"] += 1

        consistency = content_consistency(name, name_en, md, points)
        if consistency["review_needed"]:
            mat["content_review"] = consistency

        # 课程大纲依赖对齐/支撑要点，必须在这两者确定之后生成
        # 仍标记 misassigned_points 的节点：官方条款本地缺失，另给一份「做课主线」，
        # 优先复用中文等价课标节点的真实要点，绝不把错位条款当讲解依据。
        if consistency["review_needed"] and consistency.get("misassigned_points"):
            authoring = []
            borrowed = find_authoring_points(mat, authoring_pool)
            if borrowed:
                authoring = borrowed["points"]
            for relc in rel[:2]:
                for cand in (D / "kp").rglob(f"{relc['cn_id']}.json"):
                    if "_backups" in cand.parts:
                        continue
                    try:
                        ckp = json.loads(cand.read_text(encoding="utf-8"))
                    except Exception:
                        continue
                    authoring = [clean(p, 160) for p in (ckp.get("curriculum_points") or [])[:3] if clean(p)]
                    break
                if authoring:
                    break
            if not authoring:
                authoring = [f"围绕「{name}」梳理核心概念、成立条件与典型误用",
                             f"结合一个真实情境说明「{name}」的应用方式与证据要求"]
            mat["authoring_points"] = {
                "points": authoring,
                "source": (f"same-topic curriculum points from {borrowed['source_id']}" if borrowed
                           else ("equivalent CN curriculum points" if rel else "topic-generated (not official syllabus)")),
                "note": "仅用于课件制作主线；权威 curriculum_points 中的错位条款仍待核对课标原文",
            }
            mat["curriculum_points"] = points[:4]  # 权威要点原样保留，便于溯源
            stats["with_authoring_points"] += 1
            if borrowed:
                stats["authoring_borrowed"] += 1
            # 清空按错位条款生成的 2026-08 讲稿派生内容，避免做课时误用 PED/细胞周期等错主题例题
            mat["core_concepts"] = []
            mat["worked_example"] = {}
            mat["misconceptions"] = []
            mat["diagnostic_questions"] = []
            mat["real_world_scenarios"] = []
            mat["content_review"]["note"] = "已清空按错位条款生成的历史讲稿派生内容；做课请以 authoring_points 为主线"
            # 用自洽的做课主线重算学习目标，避免把错位条款写进目标
            mat["learning_objectives"] = authoring[:2]
        mat["course_outline"] = derive_course_outline(name, mat)

        if cur == "cn-unified":
            key = f"university/{subj}"
        elif cur in ("ap", "ib", "us", "cambridge"):
            key = f"international/{cur}"
        else:
            key = "other"
        groups[key][nid] = mat
        stats[key] += 1
        if md:
            stats["with_chinese_lecture"] += 1
        if en:
            stats["with_uni_enrichment"] += 1
        if rel:
            stats["with_cn_equivalence"] += 1
        if diagnostic:
            stats["with_diagnostics"] += 1

    # ── 写分片 ──
    shards = []
    for key, payload in sorted(groups.items()):
        fp = OUT / f"{key}.json"
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_text(json.dumps(payload, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
        shards.append({"file": f"data/course-materials/{key}.json", "group": key,
                       "nodes": len(payload), "bytes": fp.stat().st_size})

    manifest = {
        "version": "1.0.0",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "purpose": "非中文课标节点（国际课标）与大学/工程进阶节点的课件制作素材层；与 canonical 派生层解耦，不参与知识图谱门禁",
        "policy": "从 data/kp/**、data/pbl/university-enrichment.json、data/curriculum-equivalences.json 本地语义抽取重组，零外部 API 调用；不修改权威树与派生层",
        "total_nodes": len(noncn),
        "groups": {"international": sum(v for k, v in stats.items() if k.startswith("international/")),
                   "university": sum(v for k, v in stats.items() if k.startswith("university/")),
                   "other": stats.get("other", 0)},
        "coverage": {
            "with_chinese_lecture": stats["with_chinese_lecture"],
            "with_university_enrichment": stats["with_uni_enrichment"],
            "with_cn_equivalence": stats["with_cn_equivalence"],
            "with_diagnostics": stats["with_diagnostics"],
            "with_aligned_points": stats["with_aligned_points"],
            "with_supporting_points": stats["with_supporting_points"],
            "with_authoring_points": stats["with_authoring_points"],
            "authoring_borrowed_from_real_curriculum": stats["authoring_borrowed"],
        },
        "shards": shards,
        "usage": {
            "cli": "python3 scripts/get-course-material.py --id <node_id>",
            "direct": "data/course-materials/<group>/<curriculum_or_subject>.json 中以 node_id 为键取素材对象",
            "fields": ["definition_zh", "curriculum_points", "core_concepts", "skills", "bloom_level",
                       "core_competencies", "learning_objectives", "course_outline", "worked_example",
                       "misconceptions", "diagnostic_questions", "real_world_scenarios",
                       "interactive_resources", "related_cn_nodes", "prerequisite_names"],
        },
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"OK course-materials: {len(noncn)} nodes in {len(shards)} shards")
    print("  groups:", manifest["groups"], "coverage:", manifest["coverage"])
    for sh in shards:
        print(f"  {sh['file']}: {sh['nodes']} nodes, {sh['bytes']/1024:.0f} KB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
