#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""课件制作素材查询 CLI（零外部 API）。

用法:
  python3 scripts/get-course-material.py --id cs-quicksort
  python3 scripts/get-course-material.py --id bio-ib-dp-water --section course_outline
  python3 scripts/get-course-material.py --search "光合作用" --limit 10
  python3 scripts/get-course-material.py --stats
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "data" / "course-materials"


def load_shards() -> dict[str, dict]:
    out = {}
    for fp in sorted(OUT.rglob("*.json")):
        if fp.name == "manifest.json":
            continue
        out.update(json.loads(fp.read_text(encoding="utf-8")))
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--id", help="节点 ID，输出完整课程素材 JSON")
    ap.add_argument("--section", help="只输出指定字段（如 course_outline / learning_objectives）")
    ap.add_argument("--search", help="按中英文名称模糊搜索")
    ap.add_argument("--subject", help="按学科过滤（配合 --search/--stats）")
    ap.add_argument("--limit", type=int, default=10)
    ap.add_argument("--stats", action="store_true")
    args = ap.parse_args()

    manifest = json.loads((OUT / "manifest.json").read_text(encoding="utf-8"))
    if args.stats:
        print(json.dumps(manifest, ensure_ascii=False, indent=2))
        return 0

    nodes = load_shards()
    if args.id:
        mat = nodes.get(args.id)
        if not mat:
            print(f"未找到节点 {args.id}（素材层共 {len(nodes)} 节点）")
            return 1
        if args.section:
            print(json.dumps(mat.get(args.section), ensure_ascii=False, indent=2))
        else:
            print(json.dumps(mat, ensure_ascii=False, indent=2))
        return 0

    if args.search:
        q = args.search.strip().lower()
        hits = [m for m in nodes.values()
                if q in str(m.get("name") or "").lower() or q in str(m.get("name_en") or "").lower()
                or q in str(m.get("definition_zh") or "").lower()]
        if args.subject:
            hits = [m for m in hits if m.get("subject") == args.subject]
        hits.sort(key=lambda m: (0 if q in str(m.get("name") or "").lower() else 1, m["id"]))
        print(f"命中 {len(hits)} 个（显示前 {args.limit} 个）:")
        for m in hits[:args.limit]:
            print(f"  {m['id']:60s} | {m['curriculum_label']:20s} | {m['name'][:36]}")
        return 0

    ap.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
