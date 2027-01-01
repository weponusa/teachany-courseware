#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
修复国际课标树 curriculum_points 系统性错位 + 大学层节点中文名机翻。

背景：2026 年生成国际课标树时，同一条 syllabus 片段被重复分配给 10+ 个
语义不相干的节点（如 PED 条款给「货币与银行」、酶条款给「水的性质与生命」），
导致 2026-08 的 KP 中文讲稿也按错误要点生成，做课件时内容错配。

修复策略（零外部 API，可审计，不伪造官方条款）：
  1. 每个国际树文件内部建立「syllabus 片段池」（该文件所有已有要点去重）。
  2. 计算节点 name/name_en 与片段的中英文语义相关度；
     仅当「当前要点相关度低」且「池中存在明显更相关的片段」时重新分配 Top2-3，
     原要点完整保留在 points_alignment.original_points 便于审计/回滚。
  3. 若池中确无相关片段，保留原要点并标记 pool_miss（不编造条款）。
  4. 大学层（cn-unified）节点中文名机翻（如「杂交积」「相位图」）用
     2026-08 中文讲稿标题的规范术语替换，name_en / id 不变。

用法:
  python3 scripts/align-international-points.py --dry-run
  python3 scripts/align-international-points.py
"""
from __future__ import annotations

import argparse
import json
import re
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
D = ROOT / "data"
TREES = D / "trees"
KP = D / "kp"
INTL = ("ap", "ib", "us", "cambridge")
NOW = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

STOP_EN = {"the", "and", "for", "with", "from", "into", "that", "this", "are", "was", "were",
           "students", "should", "understand", "describe", "define", "explain", "state", "limited",
           "including", "topic", "guidance", "content", "learning", "outcomes", "candidates",
           "able", "structure", "continued", "definition", "calculation", "interpretation"}


def zh_bigrams(s: str) -> set[str]:
    t = re.sub(r"[^\u4e00-\u9fa5]", "", str(s or ""))
    return {t[i:i + 2] for i in range(len(t) - 1)} if len(t) >= 2 else set()


def en_tokens(s: str) -> set[str]:
    t = str(s or "").lower()
    return {w for w in re.findall(r"[a-z]{3,}", t) if w not in STOP_EN}


def norm_id(s: str) -> set[str]:
    """把节点 id 里的英文词也纳入，弥补中文名机翻/英文名为空的情况。"""
    return {w for w in re.findall(r"[a-z]{3,}", str(s or "").lower()) if w not in STOP_EN}


def relevance(node: dict, point: str) -> float:
    """节点名/英文名/id 与 syllabus 片段的相关度（0~1）。"""
    nb = zh_bigrams(node.get("name"))
    ne = en_tokens(node.get("name_en")) | en_tokens(node.get("name")) | norm_id(node.get("id"))
    pb = zh_bigrams(point)
    pe = en_tokens(point)
    score = 0.0
    if nb and pb:
        score = max(score, len(nb & pb) / max(2, min(len(nb), len(pb))) * 0.9)
    if ne and pe:
        score = max(score, len(ne & pe) / max(2, min(len(ne), len(pe))) * 1.0)
    # 英文片段里的完整术语命中节点名（如 "enzymes" in node "C1 酶与代谢"）
    if ne and pe and (ne & pe):
        score += 0.15
    return min(1.0, score)


def clean_title(md: str) -> str:
    for line in str(md or "").splitlines():
        s = line.strip()
        if s.startswith("## "):
            t = re.sub(r"^##\s*", "", s).strip()
            t = re.sub(r"[（(].*?[）)]", "", t)
            t = re.sub(r"(详解|简介|知识点详解|入门|基础|Intro|Overview)$", "", t).strip()
            return t[:36]
    return ""


def kp_index() -> dict[str, Path]:
    out = {}
    for fp in KP.rglob("*.json"):
        if "_backups" in fp.parts:
            continue
        out[fp.stem] = fp
    return out


def flagged_university_ids() -> set[str]:
    """只修素材层明确标记「内容需核对」的大学节点，避免大规模误改正常中文名。"""
    out = set()
    cm = D / "course-materials"
    if not cm.exists():
        return out
    for fp in cm.rglob("*.json"):
        if fp.name == "manifest.json":
            continue
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        for nid, m in data.items():
            if m.get("content_review") and m.get("curriculum") == "cn-unified":
                out.add(nid)
    return out


def parse_grade(v) -> int:
    if isinstance(v, int):
        return v
    m = re.search(r"\d+", str(v or ""))
    return int(m.group(0)) if m else 0


def align_international(dry: bool, stats: Counter) -> None:
    for fp in sorted(TREES.rglob("*.json")):
        rel = str(fp.relative_to(TREES))
        if rel.split("/")[0] not in INTL or fp.name.startswith("_"):
            continue
        data = json.loads(fp.read_text(encoding="utf-8"))
        nodes = [n for dom in data.get("domains") or [] for n in dom.get("nodes") or []]
        if not nodes:
            continue

        pool: dict[str, str] = {}
        for n in nodes:
            for p in n.get("curriculum_points") or []:
                s = str(p).strip()
                if s and s not in pool:
                    pool[s] = s
        pool_list = list(pool)
        if not pool_list:
            continue

        changed = 0
        for n in nodes:
            cur = [str(p).strip() for p in (n.get("curriculum_points") or []) if str(p).strip()]
            cur_scores = [relevance(n, p) for p in cur]
            best_cur = max(cur_scores) if cur_scores else 0.0
            ranked = sorted(((relevance(n, p), p) for p in pool_list), key=lambda x: (-x[0], x[1]))[:3]
            best_pool = ranked[0][0] if ranked else 0.0
            # 只在「当前要点明显不相关」且「池中明显更相关」时重新分配
            if best_cur >= 0.34 or best_pool < 0.42 or best_pool - best_cur < 0.20:
                if best_cur < 0.20 and best_pool < 0.42:
                    stats["pool_miss"] += 1
                continue
            chosen, seen_head = [], set()
            for sc, p in ranked:
                head = re.sub(r"\s+", " ", p)[:60]
                if sc >= max(0.34, best_pool - 0.25) and head not in seen_head:
                    seen_head.add(head)
                    chosen.append(p)
                if len(chosen) >= 3:
                    break
            if not chosen or set(chosen) == set(cur):
                continue
            n.setdefault("points_alignment", {})
            n["points_alignment"] = {
                "fixed_at": NOW,
                "method": "intra-file syllabus pool semantic re-alignment",
                "original_points": cur,
                "score_before": round(best_cur, 3),
                "score_after": round(best_pool, 3),
            }
            n["curriculum_points"] = chosen
            changed += 1
            stats["points_realigned"] += 1

        if changed:
            stats["intl_files_changed"] += 1
            if not dry:
                fp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(f"  {rel}: {changed}/{len(nodes)} nodes re-aligned (pool={len(pool_list)})")


def fix_university_names(dry: bool, stats: Counter) -> None:
    """大学层中文名机翻修正（限定在素材层标记的 cn-unified 节点）。"""
    idx = kp_index()
    whitelist = flagged_university_ids()
    print(f"  whitelist (flagged university nodes): {len(whitelist)}")
    for fp in sorted((TREES / "cn-unified").glob("*.json")):
        data = json.loads(fp.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not data.get("domains"):
            continue
        changed = 0
        for dom in data["domains"]:
            for n in dom.get("nodes") or []:
                nid = n["id"]
                if parse_grade(n.get("grade")) != 0 or nid not in whitelist:
                    continue
                name = str(n.get("name") or "")
                kp_fp = idx.get(nid)
                if not kp_fp:
                    continue
                kp = json.loads(kp_fp.read_text(encoding="utf-8"))
                md = (kp.get("supplements") or {}).get("curriculum_md_raw") or ""
                title = clean_title(md)
                # 只修：讲稿中文术语明确、且现有名字与英文原名/讲稿术语重合度低
                if not title or title == name:
                    continue
                overlap = len(zh_bigrams(name) & zh_bigrams(title)) / max(1, len(zh_bigrams(name)))
                if relevance(n, title) < 0.55 and overlap < 0.30:
                    n.setdefault("name_alignment", {})
                    n["name_alignment"] = {"fixed_at": NOW, "original_name": name,
                                           "source": "kp supplements.curriculum_md_raw title"}
                    n["name"] = title
                    changed += 1
                    stats["names_fixed"] += 1
        if changed:
            stats["uni_files_changed"] += 1
            if not dry:
                fp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(f"  cn-unified/{fp.name}: {changed} names fixed")


def cross_file_realign(dry: bool, stats: Counter) -> None:
    """对素材层仍标记 misassigned_points 的节点，从全体系 syllabus 片段池找同主题条款归位。

    只在「找到明显更相关的同主题条款」时替换，原要点留档并标注来源体系，
    不编造条款；找不到则保留原要点与待核对标记。
    """
    cm = D / "course-materials"
    if not cm.exists():
        return
    misassigned = set()
    for fp in cm.rglob("*.json"):
        if fp.name == "manifest.json":
            continue
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        for nid, m in data.items():
            if (m.get("content_review") or {}).get("misassigned_points"):
                misassigned.add(nid)
    if not misassigned:
        return

    files = [fp for fp in sorted(TREES.rglob("*.json"))
             if str(fp.relative_to(TREES)).split("/")[0] in INTL]
    clause_pool: dict[str, tuple[str, str]] = {}  # clause -> (rel, curriculum)
    tree_by_file = {}
    for fp in files:
        rel = str(fp.relative_to(TREES))
        data = json.loads(fp.read_text(encoding="utf-8"))
        tree_by_file[rel] = data
        for dom in data.get("domains") or []:
            for n in dom.get("nodes") or []:
                for p in n.get("curriculum_points") or []:
                    s = str(p).strip()
                    if s and s not in clause_pool:
                        clause_pool[s] = (rel, rel.split("/")[0])

    pool_list = list(clause_pool)
    changed_by_file: dict[str, int] = defaultdict(int)
    for rel, data in tree_by_file.items():
        for dom in data.get("domains") or []:
            for n in dom.get("nodes") or []:
                if n["id"] not in misassigned:
                    continue
                cur = [str(p).strip() for p in (n.get("curriculum_points") or []) if str(p).strip()]
                cur_best = max((relevance(n, p) for p in cur), default=0.0)
                ranked = sorted(((relevance(n, p), p) for p in pool_list), key=lambda x: (-x[0], x[1]))[:3]
                if not ranked or ranked[0][0] < 0.45 or ranked[0][0] - cur_best < 0.25:
                    continue
                chosen, seen = [], set()
                for sc, p in ranked:
                    head = re.sub(r"\s+", " ", p)[:60]
                    if sc >= 0.40 and head not in seen:
                        seen.add(head)
                        chosen.append(p)
                    if len(chosen) >= 2:
                        break
                if not chosen or set(chosen) == set(cur):
                    continue
                sources = sorted({clause_pool[p][1] for p in chosen})
                n["cross_file_alignment"] = {
                    "fixed_at": NOW,
                    "method": "cross-curriculum syllabus pool semantic re-alignment",
                    "source_curricula": sources,
                    "original_points": cur,
                    "score_before": round(cur_best, 3),
                    "score_after": round(ranked[0][0], 3),
                }
                n["curriculum_points"] = chosen
                changed_by_file[rel] += 1
                stats["cross_file_realigned"] += 1

    for rel, cnt in sorted(changed_by_file.items()):
        print(f"  {rel}: {cnt} cross-file re-aligned")
        if not dry:
            (TREES / rel).write_text(json.dumps(tree_by_file[rel], ensure_ascii=False, indent=2) + "\n",
                                     encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--cross-file", action="store_true",
                    help="第二阶段：对素材层仍标记 misassigned_points 的节点做全体系条款归位")
    args = ap.parse_args()
    stats = Counter()
    if args.cross_file:
        print("=== cross-file syllabus clause re-alignment ===")
        cross_file_realign(args.dry_run, stats)
    else:
        print("=== international curriculum_points alignment ===")
        align_international(args.dry_run, stats)
        print("=== university name alignment ===")
        fix_university_names(args.dry_run, stats)
    print("\nSTATS", dict(stats), "DRY-RUN" if args.dry_run else "APPLIED")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
