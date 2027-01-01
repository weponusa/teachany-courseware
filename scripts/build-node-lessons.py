#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
把 data/course-materials/ 的 8699 份结构化备课包，编译成「知识精讲课件」的懒加载分片。

背景
----
知识图谱 9994 个节点里有 6641 个 status=placeholder（国际课标 1520 + 大学/工程 5121），
点开只有「📝 待创建」骨架；但本地 data/course-materials/ 早已备好每个节点的中文精讲、
课标锚点、带答案解析的诊断题、真实情境、易错点、课程大纲等素材，只是从未生成可点开的课件页。

为什么不是生成 8699 个 HTML
--------------------------
Cloudflare Pages 免费版上限 20000 文件，build-publish-site.sh 的门禁是 19000；
community/ 已有 1046 门课件。全量生成独立页面会直接撑爆配额。
本脚本改为：1 个通用精讲页 node-lesson.html?node=<id> + 32 份按 node_id 哈希的素材分片，
页面只按需加载 index.json（一次）与目标分片（一次）。

输出（都落在 data/lessons/，由 build-publish-site.sh 的 data/ rsync 自动带入发布目录）：
  index.json   node_id → {s: 分片名, n: 名称, sub: 学科, c: 课标, g: 年级, d: 领域}
  s00.json .. s31.json   精简后每节点一份 pack

清洗原则（避免把英文机翻垃圾冒充中文精讲）：
  - 中文占比 < 0.25 且 >120 字符的长段落 → 归入 syllabus_en（课标原文，页面折叠展示）
  - 中文内容截断到合理长度，保留完整诊断题/答案解析/易错点
  - 不新增、不编造任何学科结论；全部字段均来自本地 course-materials 与 kp 派生层

幂等：可重复运行；不修改权威树、registry.json、community/ 与 6 份图谱派生层。
用法：python3 scripts/build-node-lessons.py [--dry-run]
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MATERIALS = ROOT / "data" / "course-materials"
KP = ROOT / "data" / "kp"
META = ROOT / "data" / "nodes-metadata.json"
REGISTRY = ROOT / "registry.json"
COMMUNITY = ROOT / "community" / "index.json"
OUT = ROOT / "data" / "lessons"
SHARDS = 32


def cn_ratio(s: str) -> float:
    if not s:
        return 0.0
    return sum(1 for c in s if "\u4e00" <= c <= "\u9fff") / len(s)


def txt(v, cap: int = 400) -> str:
    s = v if isinstance(v, str) else ("" if v is None else str(v))
    s = re.sub(r"\s+", " ", s).strip()
    return s[:cap]


def txt_keep_lines(v, cap: int = 600) -> str:
    """诊断题题干要保留 A./B./C./D. 的分行结构，否则选择题会被压成简答题。"""
    s = v if isinstance(v, str) else ("" if v is None else str(v))
    s = "\n".join(re.sub(r"[ \t]+", " ", line).strip() for line in s.splitlines()).strip()
    return s[:cap]


def dedup(items, cap: int, limit: int = 8) -> list[str]:
    out, seen = [], set()
    for v in items or []:
        s = txt(v, cap)
        if not s or s in seen:
            continue
        seen.add(s)
        out.append(s)
        if len(out) >= limit:
            break
    return out


def split_syllabus(items, cap: int = 400, limit: int = 6):
    """返回 (中文要点, 英文课标原文)"""
    zh, en = [], []
    for v in items or []:
        s = txt(v, cap)
        if not s:
            continue
        # 英文课标原文 / 机翻截断片段（>60 字符且几乎无中文）归入课标原文折叠区，
        # 不冒充「核心概念」中文精讲。
        if cn_ratio(s) < 0.25 and len(s) > 60:
            if len(en) < 2:
                en.append(s[:400])
        else:
            if len(zh) < limit:
                zh.append(s)
    return zh, en


def shard_of(node_id: str) -> str:
    h = int(hashlib.sha1(node_id.encode("utf-8")).hexdigest()[:8], 16)
    return f"s{h % SHARDS:02d}"


def clean_pack(e: dict) -> dict:
    points, syllabus_en = split_syllabus(e.get("curriculum_points"))
    concepts, concepts_en = split_syllabus(e.get("core_concepts"), limit=6)
    for s in concepts_en:
        if s not in syllabus_en and len(syllabus_en) < 2:
            syllabus_en.append(s)

    outline = []
    for sec in e.get("course_outline") or []:
        if not isinstance(sec, dict):
            continue
        focus = txt(sec.get("focus"), 300)
        activity = txt(sec.get("activity"), 200)
        if focus or activity:
            outline.append({
                "section": txt(sec.get("section"), 40),
                "focus": focus,
                "activity": activity,
            })
        if len(outline) >= 8:
            break

    qs = []
    for q in e.get("diagnostic_questions") or []:
        if not isinstance(q, dict):
            continue
        stem = txt_keep_lines(q.get("stem"), 600)
        if not stem:
            continue
        qs.append({
            "stem": stem,
            "answer": txt(q.get("answer"), 300),
            "explain": txt(q.get("explain"), 600),
            "type": txt(q.get("type"), 30),
        })
        if len(qs) >= 6:
            break

    misc = []
    for m in e.get("misconceptions") or []:
        if isinstance(m, dict):
            cue = txt(m.get("cue"), 300)
            typ = txt(m.get("type"), 30)
        else:
            cue, typ = txt(m, 300), ""
        if cue:
            misc.append({"cue": cue, "type": typ})
        if len(misc) >= 6:
            break

    pre = []
    for p in e.get("prerequisite_names") or []:
        if isinstance(p, dict):
            pid, pname = txt(p.get("id"), 120), txt(p.get("name"), 80)
        else:
            pid, pname = txt(p, 120), ""
        if pid:
            pre.append({"id": pid, "name": pname})
        if len(pre) >= 8:
            break

    rel = []
    for r in e.get("related_cn_nodes") or []:
        if isinstance(r, dict):
            rid, rname = txt(r.get("id"), 120), txt(r.get("name"), 80)
        else:
            rid, rname = txt(r, 120), ""
        if rid and rid not in rel:
            rel.append({"id": rid, "name": rname})
        if len(rel) >= 8:
            break

    we = e.get("worked_example") or {}
    pack = {
        "id": txt(e.get("id"), 120),
        "name": txt(e.get("name"), 100),
        "name_en": txt(e.get("name_en"), 120),
        "curriculum": txt(e.get("curriculum"), 40),
        "curriculum_label": txt(e.get("curriculum_label"), 80),
        "stage": txt(e.get("stage"), 30),
        "grade": e.get("grade") or 0,
        "subject": txt(e.get("subject"), 40),
        "subject_label": txt(e.get("subject_label"), 60),
        "domain": txt(e.get("domain"), 60),
        "domain_label": txt(e.get("domain_label"), 120),
        "definition_zh": txt(e.get("definition_zh"), 600),
        "points": points,
        "syllabus_en": syllabus_en,
        "concepts": concepts,
        "learning_objectives": dedup(e.get("learning_objectives"), 240, 6),
        "real_world_scenarios": dedup(e.get("real_world_scenarios"), 200, 4),
        "skills": dedup(e.get("skills"), 200, 6),
        "bloom_level": txt((e.get("bloom_level") or {}).get("label"), 30),
        "core_competencies": dedup(e.get("core_competencies"), 40, 8),
        "worked_example": {
            "stem": txt_keep_lines(we.get("stem"), 600) if isinstance(we, dict) else "",
            "solution_outline": txt(we.get("solution_outline"), 400) if isinstance(we, dict) else "",
        },
        "misconceptions": misc,
        "diagnostic_questions": qs,
        "interactive_resources": dedup(e.get("interactive_resources"), 120, 6),
        "prerequisite_names": pre,
        "related_cn_nodes": rel,
        "course_outline": outline,
        "authoring_points": dedup(e.get("authoring_points"), 300, 4),
        "content_review": txt((e.get("content_review") or {}).get("note") if isinstance(e.get("content_review"), dict) else "", 300),
    }
    # 去掉空字段，压缩体积
    pack = {k: v for k, v in pack.items() if v not in ("", [], {}, 0, None)}
    # 国际课程里有些 definition_zh 只是「中文名：English」的拼接，用已有中文概念补足，
    # 避免精讲页开头只有一行空壳定义（不新增任何学科结论）。
    definition = pack.get("definition_zh", "")
    cn_chars = sum(1 for c in definition if "\u4e00" <= c <= "\u9fff")
    if cn_chars < 12:
        chinese_concept = next((c for c in pack.get("concepts", []) if cn_ratio(c) >= 0.5), "")
        if chinese_concept:
            pack["definition_zh"] = (definition + " · " + chinese_concept[:200]).strip(" ·")
    return pack


def kp_to_pack(kp: dict, node: dict, name_by_id: dict) -> dict:
    """把 data/kp/** 的中国 K12 知识点素材转成与 course-materials 同构的精讲 pack。

    只搬运、不改写作科结论：课标要点、教材精讲、易错点（含纠错建议）、
    诊断题（含答案与解析）、记忆锚点、真实情境、教材章节、核心素养均来自本地 KP 文件。
    """
    tc = kp.get("textbook_content") or {}
    summary = txt(tc.get("summary") if isinstance(tc, dict) else "", 600)
    points = dedup(kp.get("curriculum_points"), 400, 6)
    definition = summary or (points[0] if points else "")
    chapter = txt(kp.get("textbook_chapter"), 120)

    qs = []
    for q in kp.get("exercises") or []:
        if not isinstance(q, dict):
            continue
        stem = txt_keep_lines(q.get("stem"), 600)
        if not stem:
            continue
        qs.append({
            "stem": stem,
            "answer": txt(q.get("answer"), 400),
            "explain": txt(q.get("explain"), 600),
            "type": txt(q.get("type"), 30),
        })
        if len(qs) >= 6:
            break

    misc = []
    for m in kp.get("errors") or []:
        if not isinstance(m, dict):
            continue
        cue = txt(m.get("description"), 300)
        if not cue:
            continue
        correction = txt(m.get("correction"), 300)
        misc.append({"cue": cue + (f"（纠错：{correction}）" if correction else ""), "type": txt(m.get("type"), 30)})
        if len(misc) >= 6:
            break

    scenarios = dedup(kp.get("real_world"), 200, 4)
    anchors = dedup(kp.get("memory_anchors"), 240, 4)

    # 课程路径只组织已有素材的展示顺序，不新增学科结论
    outline = []
    if points:
        outline.append({"section": "课标要求", "focus": points[0], "activity": "对照教材章节 " + chapter if chapter else "先明确本课要达成什么"})
    if summary:
        outline.append({"section": "教材精讲", "focus": summary, "activity": "结合核心概念与关键术语逐层拆解"})
    if misc:
        outline.append({"section": "易错辨析", "focus": misc[0]["cue"], "activity": "对照纠错建议辨析自己的理解"})
    if qs:
        outline.append({"section": "诊断练习", "focus": qs[0]["stem"], "activity": "独立完成并核对答案与解析"})
    if scenarios:
        outline.append({"section": "迁移应用", "focus": scenarios[0], "activity": "把本课方法迁移到真实情境"})

    pre = []
    for pid in (node.get("prerequisites") or [])[:8]:
        if pid in name_by_id:
            pre.append({"id": pid, "name": name_by_id[pid]})
    rel = []
    for rid in (node.get("related_nodes") or [])[:8]:
        if rid in name_by_id:
            rel.append({"id": rid, "name": name_by_id[rid]})

    competencies = []
    if isinstance(tc, dict):
        competencies = dedup(tc.get("core_competencies"), 40, 8)
    if not competencies:
        sup = kp.get("supplements") or {}
        competencies = dedup((sup.get("cn_curriculum") or {}).get("core_literacy"), 40, 8)

    pack = {
        "id": txt(kp.get("kp_id") or node.get("id"), 120),
        "name": txt(kp.get("name") or node.get("name"), 100),
        "name_en": txt(kp.get("name_en"), 120),
        "curriculum": "cn",
        "curriculum_label": "中国国家课程标准（2022年版）",
        "stage": txt(kp.get("stage") or node.get("stage"), 30),
        "grade": kp.get("grade") or node.get("grade") or 0,
        "subject": txt(kp.get("subject") or node.get("subject"), 40),
        "subject_label": txt(kp.get("subject_name"), 60),
        "domain": txt(kp.get("domain_id") or node.get("domain"), 60),
        "domain_label": txt(kp.get("domain_name"), 120),
        "definition_zh": definition,
        "points": points,
        "concepts": anchors,
        "skills": [],
        "core_competencies": competencies,
        "worked_example": {"stem": qs[0]["stem"], "solution_outline": qs[0]["answer"]} if qs else {},
        "misconceptions": misc,
        "diagnostic_questions": qs,
        "real_world_scenarios": scenarios,
        "interactive_resources": dedup(kp.get("interactive_resources"), 120, 6),
        "prerequisite_names": pre,
        "related_cn_nodes": rel,
        "course_outline": outline,
        "textbook_chapter": chapter,
        "textbook_semester": txt(kp.get("textbook_semester"), 20),
    }
    return {k: v for k, v in pack.items() if v not in ("", [], {}, 0, None)}


def collect_cn_kp_gaps(existing_ids: set) -> tuple[dict, int]:
    """找出「树里 active、但 registry/community 里没有任何课件」的中国 K12 节点。"""
    if not META.exists() or not REGISTRY.exists():
        return {}, 0
    meta_nodes = json.loads(META.read_text(encoding="utf-8")).get("nodes") or []
    name_by_id = {n["id"]: n.get("name", "") for n in meta_nodes}
    covered = set()
    for fp in (REGISTRY, COMMUNITY):
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
            for c in (data.get("courses") or []):
                if c.get("node_id"):
                    covered.add(c["node_id"])
        except Exception:
            pass

    out = {}
    for n in meta_nodes:
        nid = n.get("id")
        if not nid or nid in existing_ids or nid in covered:
            continue
        if not str(n.get("graph_path") or "").startswith("cn/"):
            continue
        fp = KP / str(n.get("subject") or "") / f"{nid}.json"
        if not fp.exists():
            continue
        try:
            kp = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        # kp_to_pack 已输出精简 pack，不能再过 clean_pack（字段名口径不同会丢 points/concepts）
        out[nid] = kp_to_pack(kp, n, name_by_id)
    return out, len(meta_nodes)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    material_files = [
        Path(p) for p in sorted(glob.glob(str(MATERIALS / "**" / "*.json"), recursive=True))
        if Path(p).name != "manifest.json"
    ]
    if not material_files:
        raise SystemExit("❌ 找不到 data/course-materials/**/*.json")

    nodes_meta: dict[str, dict] = {}
    packs: dict[str, dict] = {}
    for fp in material_files:
        data = json.loads(fp.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            continue
        for nid, entry in data.items():
            if not isinstance(entry, dict):
                continue
            pack = clean_pack(entry)
            packs[nid] = pack
            nodes_meta[nid] = {
                "s": shard_of(nid),
                "n": pack.get("name", nid),
                "sub": pack.get("subject", ""),
                "c": pack.get("curriculum", ""),
                "g": pack.get("grade", 0),
                "d": pack.get("domain", ""),
            }

    shards: dict[str, dict] = {f"s{i:02d}": {} for i in range(SHARDS)}

    # 补上第二类空洞：CN K12 里 active 但没有任何课件的节点（素材来自 data/kp/**）
    cn_packs, meta_total = collect_cn_kp_gaps(set(packs))
    for nid, pack in cn_packs.items():
        packs[nid] = pack
        nodes_meta[nid] = {
            "s": shard_of(nid),
            "n": pack.get("name", nid),
            "sub": pack.get("subject", ""),
            "c": "cn",
            "g": pack.get("grade", 0),
            "d": pack.get("domain", ""),
        }

    for nid, pack in packs.items():
        shards[nodes_meta[nid]["s"]][nid] = pack

    index = {
        "version": 1,
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "data/course-materials/**/*.json (local semantic packs)",
        "policy": "lazy lesson shards for placeholder knowledge nodes; no authoritative tree changes",
        "total": len(packs),
        "groups": {
            "international_university_other": len(packs) - len(cn_packs),
            "cn_kp_gap": len(cn_packs),
        },
        "shards": SHARDS,
        "nodes": nodes_meta,
    }

    if args.dry_run:
        sizes = [len(json.dumps(v, ensure_ascii=False)) for v in shards.values()]
        print(json.dumps({
            "total_nodes": len(packs),
            "cn_kp_gap_nodes": len(cn_packs),
            "metadata_nodes": meta_total,
            "shards": SHARDS,
            "index_bytes": len(json.dumps(index, ensure_ascii=False)),
            "shard_bytes_min": min(sizes),
            "shard_bytes_max": max(sizes),
            "shard_bytes_sum": sum(sizes),
            "avg_pack_bytes": sum(sizes) // len(packs),
        }, ensure_ascii=False, indent=2))
        return 0

    OUT.mkdir(parents=True, exist_ok=True)
    for old in OUT.glob("s*.json"):
        old.unlink()
    (OUT / "index.json").write_text(
        json.dumps(index, ensure_ascii=False, separators=(",", ":")) + "\n", encoding="utf-8"
    )
    for name, body in shards.items():
        if body:
            (OUT / f"{name}.json").write_text(
                json.dumps(body, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
            )

    sizes = [(p.name, p.stat().st_size) for p in sorted(OUT.glob("*.json"))]
    print(f"✅ 生成 {len(packs)} 份知识精讲课件素材 → {OUT.relative_to(ROOT)}")
    print(f"   其中国际/大学/其他 {len(packs) - len(cn_packs)}，中国 K12 无课件节点补建 {len(cn_packs)}")
    print(f"   index.json: {(OUT / 'index.json').stat().st_size} bytes")
    print(f"   分片: {len(sizes)-1} 个, 合计 {sum(s for _, s in sizes if _ != 'index.json')} bytes")
    print(f"   最大分片: {max((s, n) for n, s in sizes if n != 'index.json')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
