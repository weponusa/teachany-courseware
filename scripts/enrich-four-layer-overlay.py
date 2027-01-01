#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
P3.2 四层细粒度语义模型贯通脚本

为全部中国 K12 核心节点（data/trees/cn/**/*.json）在 data/node-enrichment-overlay.json 中沉淀：
  1. sub_concepts      — 数理化生对齐 _kg-resources/K12-KGraph Concept 节点；其余学科从 KP 课标要点拆解
  2. skills            — 数理化生对齐 _kg-resources/K12-KGraph Skill 节点；其余学科从课标动词短语抽取
  3. bloom_level       — 1~6 级布鲁姆认知层级（记忆/理解/应用/分析/评价/创造）
  4. core_competencies — 教育部 2022/2017 各科权威核心素养框架（17 科 100% 覆盖）
  5. 为 P1/P3 新增节点补齐 evidence / assessment / misconceptions / prereqs_enriched

不修改 data/trees/** 与 data/kp/**；幂等可重复运行。
"""
from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WORKSPACE = ROOT.parent
D = ROOT / "data"
KG_DIR = WORKSPACE / "_kg-resources" / "K12-KGraph" / "K12-KGraph" / "subject_specific_KG"

COMPETENCIES_BY_SUBJECT = {
    "math": ["数感与量感", "符号意识与运算能力", "几何直观与空间观念", "推理意识与模型观念", "数据观念与应用意识"],
    "chinese": ["文化自信", "语言运用", "思维能力", "审美创造"],
    "english": ["语言能力", "文化意识", "思维品质", "学习能力"],
    "physics": ["物理观念", "科学思维", "科学探究", "科学态度与责任"],
    "chemistry": ["宏观辨识与微观探析", "变化观念与平衡思想", "证据推理与模型认知", "科学探究与创新意识", "科学态度与社会责任"],
    "biology": ["生命观念", "科学思维", "探究实践", "态度责任"],
    "history": ["唯物史观", "时空观念", "史料实证", "历史解释", "家国情怀"],
    "geography": ["人地协调观", "综合思维", "区域认知", "地理实践力"],
    "science": ["科学观念", "科学思维", "探究实践", "态度责任"],
    "politics": ["政治认同", "道德修养", "法治观念", "健全人格", "责任意识"],
    "info-tech": ["信息意识", "计算思维", "数字化学习与创新", "信息社会责任"],
    "psychology": ["自我认知", "情绪调适", "人际交往", "抗挫韧性", "生涯规划"],
    "general-tech": ["技术意识", "工程思维", "创新设计", "图样表达", "物化能力"],
    "cross-subject": ["问题界定与拆解", "跨学科综合思维", "科学探究与工程实践", "协作沟通与社会责任"],
    "art": ["审美感知", "艺术表现", "创意实践", "文化理解"],
    "pe-health": ["运动能力", "健康行为", "体育品德"],
    "labor": ["劳动观念", "劳动能力", "劳动习惯和品质", "劳动精神"],
}

BLOOM_RULES = [
    (6, "创造", r"设计|创作|制作|编写|策划|构建|创编|发明|优化方案|搭建|编程实现|项目实践"),
    (5, "评价", r"评价|评估|辨析|判断|权衡|论证|批判|鉴赏|对比分析|决策|伦理"),
    (4, "分析", r"分析|探究|推导|比较|归纳|演绎|推理|分类|排查|诊断|建模"),
    (3, "应用", r"应用|运用|计算|求解|测量|绘制|操作|使用|实验|解决|练习|实践"),
    (2, "理解", r"理解|解释|说明|描述|把握|概括|体会|认识|区分"),
    (1, "记忆", r"了解|知道|识记|背诵|认读|感知|初步认识"),
]


def parse_grade(v) -> int:
    if isinstance(v, int):
        return v
    m = re.search(r"\d+", str(v or ""))
    return int(m.group(0)) if m else 0


def infer_bloom(name: str, points: list[str], grade: int, difficulty: int) -> dict:
    blob = name + " " + " ".join(points or [])
    for lvl, label, pat in BLOOM_RULES:
        if re.search(pat, blob):
            # Cap elementary lower grades gently unless explicit design/create
            if grade and grade <= 3 and lvl > 4 and not re.search(r"设计|制作|创作", name):
                lvl, label = 3, "应用"
            return {"level": lvl, "label": label}
    if difficulty >= 4 or grade >= 10:
        return {"level": 4, "label": "分析"}
    if grade >= 7:
        return {"level": 3, "label": "应用"}
    return {"level": 2, "label": "理解"}


def clean_tokens(text: str) -> set[str]:
    s = re.sub(r"（[^）]*）|\([^)]*\)|[\s·—\-_：:、/，,。；;]+", "", str(text or ""))
    return {s[i:i + 2] for i in range(len(s) - 1)} if len(s) >= 2 else ({s} if s else set())


def load_k12_kgraph() -> dict[str, tuple[list[dict], list[dict]]]:
    """Load Concept and Skill nodes from K12-KGraph for math/physics/chemistry/biology."""
    out: dict[str, tuple[list[dict], list[dict]]] = {}
    if not KG_DIR.exists():
        return out
    for subj in ("math", "physics", "chemistry", "biology"):
        fp = KG_DIR / f"{subj}.json"
        if not fp.exists():
            continue
        data = json.loads(fp.read_text(encoding="utf-8"))
        concepts, skills = [], []
        for n in data.get("nodes") or []:
            nm = str(n.get("name") or "").strip()
            if not nm or len(nm) < 2:
                continue
            item = {"name": nm, "toks": clean_tokens(nm), "id": n.get("id", "")}
            if n.get("label") == "Skill":
                skills.append(item)
            else:
                concepts.append(item)
        out[subj] = (concepts, skills)
    return out


def match_kg_items(node_name: str, points: list[str], pool: list[dict], limit: int = 5) -> list[str]:
    q_toks = clean_tokens(node_name)
    if not q_toks:
        return []
    # Also include short phrases from curriculum_points
    p_toks = clean_tokens(" ".join(points[:2]))
    scored = []
    for item in pool:
        it = item["toks"]
        if not it:
            continue
        inter_n = len(q_toks & it)
        if inter_n == 0:
            continue
        jacc = inter_n / len(q_toks | it)
        bonus = 0.25 if (node_name in item["name"] or item["name"] in node_name) else 0.0
        p_bonus = 0.08 * min(3, len(p_toks & it))
        sc = jacc + bonus + p_bonus
        if sc >= 0.30:
            scored.append((sc, item["name"]))
    scored.sort(key=lambda x: (-x[0], len(x[1])))
    res, seen = [], set()
    for _, nm in scored:
        if nm not in seen:
            seen.add(nm)
            res.append(nm)
        if len(res) >= limit:
            break
    return res


def derive_sub_concepts(name: str, points: list[str], chapter: str) -> list[str]:
    res = []
    # 1. Extract bracketed items like "数据结构（列表/栈/队列/树/图）"
    m = re.search(r"[（(]([^）)]+)[）)]", name)
    if m:
        for part in re.split(r"[/、，,与及和\s]+", m.group(1)):
            p = part.strip()
            if 2 <= len(p) <= 18 and p not in res:
                res.append(p)
    # 2. Split base name on 、/与/和
    base = re.sub(r"[（(][^）)]*[）)]", "", name).strip()
    for part in re.split(r"[、/与和及：:]+", base):
        p = part.strip()
        if 2 <= len(p) <= 20 and p not in res:
            res.append(p)
    # 3. Extract clauses from curriculum_points
    for pt in (points or [])[:3]:
        pt_c = re.sub(r"^【[^】]+】", "", str(pt)).strip()
        for seg in re.split(r"[；;。，,]", pt_c):
            s = seg.strip()
            if 4 <= len(s) <= 24 and s not in res:
                res.append(s)
            if len(res) >= 5:
                break
        if len(res) >= 5:
            break
    return res[:5] if res else [name]


def derive_skills(name: str, points: list[str]) -> list[str]:
    res = []
    for pt in (points or [])[:4]:
        pt_c = re.sub(r"^【[^】]+】", "", str(pt)).strip()
        for seg in re.split(r"[；;。]", pt_c):
            s = seg.strip()
            if len(s) >= 6 and re.search(r"能|会|掌握|运用|理解|分析|设计|制作|辨析|计算|绘制|解释|比较|探究|编写|评估", s):
                s_short = s[:42] + ("…" if len(s) > 42 else "")
                if s_short not in res:
                    res.append(s_short)
            if len(res) >= 4:
                break
        if len(res) >= 4:
            break
    if not res:
        res = [f"理解并准确表述「{name}」的核心概念与适用边界", f"在真实情境中迁移运用「{name}」解决实际问题"]
    return res[:4]


def main() -> int:
    kg = load_k12_kgraph()
    ov_path = D / "node-enrichment-overlay.json"
    ov_src = json.loads(ov_path.read_text(encoding="utf-8")) if ov_path.exists() else {}
    ov_nodes = dict(ov_src.get("nodes") or {})

    # Collect all authoritative CN K12 nodes
    cn_nodes = {}
    for fp in sorted((D / "trees" / "cn").rglob("*.json")):
        if fp.name.startswith("_"):
            continue
        data = json.loads(fp.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not data.get("domains"):
            continue
        subj = data.get("subject") or fp.stem
        rel = fp.relative_to(D / "trees" / "cn")
        stage = rel.parts[0]
        for dom in data["domains"]:
            for n in dom.get("nodes") or []:
                nid = n.get("id")
                if not nid:
                    continue
                cn_nodes[nid] = (subj, stage, n)

    kg_concept_hits = 0
    kg_skill_hits = 0
    added_nodes = 0

    for nid, (subj, stage, n) in sorted(cn_nodes.items()):
        name = n.get("name") or nid
        grade = parse_grade(n.get("grade"))
        diff = int(n.get("difficulty") or 3)
        pts = list(n.get("curriculum_points") or [])
        chap = n.get("textbook_chapter") or ""
        prereqs = list(n.get("prerequisites") or [])

        # Load KP for errors/exercises/competencies
        kp_path = D / "kp" / subj / f"{nid}.json"
        kp = json.loads(kp_path.read_text(encoding="utf-8")) if kp_path.exists() else {}

        cur = dict(ov_nodes.get(nid) or {})
        if nid not in ov_nodes:
            added_nodes += 1
            cur["name"] = name
            cur["subject"] = subj
            cur["stage"] = stage
            cur["grade"] = grade
            cur["prereqs_enriched"] = [
                {"id": pid, "strength": "hard", "reason": "", "evidence": "", "assessment": ""}
                for pid in prereqs
            ]
            cur["evidence"] = pts[:3] if pts else [f"掌握「{name}」的核心概念与应用方法。"]
            exs = kp.get("exercises") or []
            cur["assessment"] = [e.get("stem", "") for e in exs[:2] if e.get("stem")] or [
                f"解释「{name}」的关键要点并完成一道情境诊断题。"
            ]
            errs = kp.get("errors") or []
            cur["misconceptions"] = [
                {
                    "id": e.get("id") or f"mc-{i+1}",
                    "cue": e.get("description", ""),
                    "diagnosis": e.get("type", "conceptual"),
                    "tutor_hint": f"围绕「{name}」回到定义与反例逐项辨析。",
                }
                for i, e in enumerate(errs[:3]) if e.get("description")
            ]

        # 4-layer semantic fields
        sub_concepts: list[str] = []
        skills: list[str] = []
        if subj in kg:
            c_pool, s_pool = kg[subj]
            sub_concepts = match_kg_items(name, pts, c_pool, limit=5)
            skills = match_kg_items(name, pts, s_pool, limit=4)
            if sub_concepts:
                kg_concept_hits += 1
            if skills:
                kg_skill_hits += 1

        if len(sub_concepts) < 2:
            for sc in derive_sub_concepts(name, pts, chap):
                if sc not in sub_concepts:
                    sub_concepts.append(sc)
                if len(sub_concepts) >= 5:
                    break
        if len(skills) < 2:
            for sk in derive_skills(name, pts):
                if sk not in skills:
                    skills.append(sk)
                if len(skills) >= 4:
                    break

        cur["sub_concepts"] = sub_concepts[:5]
        cur["skills"] = skills[:4]
        cur["bloom_level"] = infer_bloom(name, pts, grade, diff)
        kp_comp = ((kp.get("textbook_content") or {}).get("values_framework") or {}).get("core_competencies")
        cur["core_competencies"] = list(kp_comp) if kp_comp else list(COMPETENCIES_BY_SUBJECT.get(subj, ["核心素养"]))
        ov_nodes[nid] = cur

    ov_out = {
        "version": "2.0.0",
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "teachany-cn-trees + K12-KGraph + KP-diagnostics",
        "policy": "overlay-only; four-layer semantic model (sub_concepts/skills/bloom_level/core_competencies)",
        "stats": {
            "nodes": len(ov_nodes),
            "nodes_with_sub_concepts": sum(1 for v in ov_nodes.values() if v.get("sub_concepts")),
            "nodes_with_skills": sum(1 for v in ov_nodes.values() if v.get("skills")),
            "nodes_with_bloom": sum(1 for v in ov_nodes.values() if v.get("bloom_level")),
            "nodes_with_competencies": sum(1 for v in ov_nodes.values() if v.get("core_competencies")),
            "k12_kgraph_concept_aligned": kg_concept_hits,
            "k12_kgraph_skill_aligned": kg_skill_hits,
        },
        "nodes": ov_nodes,
    }
    ov_path.write_text(json.dumps(ov_out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"OK P3.2: overlay enriched total={len(ov_nodes)} (added={added_nodes}), K12-KGraph concept_hits={kg_concept_hits}, skill_hits={kg_skill_hits}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
