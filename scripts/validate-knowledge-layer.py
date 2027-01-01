#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""跨文件一致性校验：确保 6 份派生文件与 canonical 完全对齐。"""
from __future__ import annotations
import json, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
D = ROOT / "data"

def j(p): return json.loads((D / p).read_text(encoding="utf-8")) if (D / p).exists() else json.loads((ROOT / p).read_text(encoding="utf-8"))

def main():
    errs, warns = [], []
    canon = j("unified/knowledge-layer.json")
    km = j("knowledge-map-data.json")
    meta = j("nodes-metadata.json")
    sel = j("nodes-selector.json")
    idx = j("node-index.json")
    ov = j("node-enrichment-overlay.json")
    labels = j("knowledge-map-domain-labels.json")

    cids = set(canon["nodes"])
    km_ids = {n["id"] for n in km["nodes"]}
    m_ids = {n["id"] for n in meta["nodes"]}
    s_ids = {n["id"] for n in sel}
    i_ids = set(idx["nodes"])
    print("节点数 canonical/km/metadata/selector/index:",
          len(cids), len(km_ids), len(m_ids), len(s_ids), len(i_ids))
    for name, s in (("km", km_ids), ("metadata", m_ids), ("selector", s_ids), ("index", i_ids)):
        if s != cids:
            errs.append(f"{name} ID 集合与 canonical 不一致: 多 {len(s-cids)} 少 {len(cids-s)}")

    # 边端点
    dangling = [e for e in km["edges"] if e["source"] not in km_ids or e["target"] not in km_ids]
    if dangling: errs.append(f"km 悬空边 {len(dangling)} 条")
    loops = [e for e in km["edges"] if e["source"] == e["target"]]
    if loops: errs.append(f"km 自环 {len(loops)} 条")
    pairs = [(e["source"], e["target"]) for e in km["edges"]]
    if len(pairs) != len(set(pairs)): errs.append("km 存在重复边")

    # metadata 关系引用
    bad_ref = 0
    for n in meta["nodes"]:
        for f in ("prerequisites", "next_steps", "related_nodes"):
            for r in n.get(f) or []:
                if r not in m_ids: bad_ref += 1
    if bad_ref: errs.append(f"metadata 关系引用悬空 {bad_ref} 处")

    # index 与 metadata 关系一致
    m_by = {n["id"]: n for n in meta["nodes"]}
    mismatch = 0
    for nid, v in idx["nodes"].items():
        if nid in m_by and (v.get("prereq_ids") or []) != (m_by[nid].get("prerequisites") or []):
            mismatch += 1
    if mismatch: errs.append(f"index.prereq_ids 与 metadata 不一致 {mismatch} 条")

    # selector 身份一致
    s_bad = 0
    for n in sel:
        m = m_by.get(n["id"])
        if m and (n["subject"], n["grade"], n["domain"]) != (m["subject"], m["grade"], m["domain"]):
            s_bad += 1
    if s_bad: errs.append(f"selector 与 metadata 身份不一致 {s_bad} 条")

    # overlay 节点有效
    ov_bad = [k for k in ov["nodes"] if k not in cids]
    if ov_bad: errs.append(f"overlay 死 ID {len(ov_bad)} 个")

    # PBL CN 候选池
    pbl_cn = [n for n in meta["nodes"] if str(n.get("graph_path") or "").startswith("cn/")]
    print("PBL CN 候选池(graph_path 以 cn/ 开头):", len(pbl_cn))
    if len(pbl_cn) < 900: errs.append("PBL CN 候选池异常缩小")

    # ── 源码树硬门禁（0 悬空引用 / 0 环 DAG / 0 逆年级前置 / 0 双源漂移 / 100% KP 覆盖）──
    from collections import Counter, defaultdict
    trees_dir = D / "trees"
    cn_nodes, uni_nodes, raw_all = {}, {}, {}
    for fp in sorted(trees_dir.rglob("*.json")):
        if fp.name.startswith("_"): continue
        try:
            tdata = json.loads(fp.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(tdata, dict) or not tdata.get("domains"): continue
        rel = str(fp.relative_to(trees_dir)).replace("\\", "/")
        for dom in tdata["domains"]:
            for n in dom.get("nodes") or []:
                nid = n.get("id")
                if not nid: continue
                raw_all[nid] = n
                if rel.startswith("cn/"):
                    cn_nodes[nid] = n
                elif rel.startswith("cn-unified/"):
                    uni_nodes[nid] = n

    # Check A: raw tree dangling prerequisites/extends/parallel
    raw_broken = []
    for scope_name, scope_map in (("cn", cn_nodes), ("cn-unified", uni_nodes)):
        for nid, n in scope_map.items():
            for fld in ("prerequisites", "extends", "parallel"):
                for ref in (n.get(fld) or []):
                    if isinstance(ref, str) and ref not in scope_map and ref not in raw_all:
                        raw_broken.append((scope_name, nid, fld, ref))
    if raw_broken:
        errs.append(f"源码树存在悬空引用 {len(raw_broken)} 处 (样例: {raw_broken[:3]})")

    # Check B: Global DAG cycle check on canonical prerequisite edges (Kahn)
    adj = defaultdict(list)
    indeg = Counter()
    for e in canon["edges"]:
        if e["type"] == "prerequisite":
            adj[e["source"]].append(e["target"])
            indeg[e["target"]] += 1
    q = [nid for nid in cids if indeg[nid] == 0]
    visited = 0
    while q:
        u = q.pop()
        visited += 1
        for v in adj[u]:
            indeg[v] -= 1
            if indeg[v] == 0:
                q.append(v)
    cyc_cnt = len(cids) - visited
    if cyc_cnt > 0:
        cyc_sample = [nid for nid, d in indeg.items() if d > 0][:5]
        errs.append(f"canonical 先修图存在环（阻塞 {cyc_cnt} 个节点，样例: {cyc_sample}）")

    # Check C: CN monotonic grade check (src.grade <= dst.grade)
    def _grade_num(v):
        if isinstance(v, int): return v
        if isinstance(v, str) and v.isdigit(): return int(v)
        return None
    rev_grade = []
    for nid, n in cn_nodes.items():
        dg = _grade_num(n.get("grade"))
        if dg is None: continue
        for pid in (n.get("prerequisites") or []):
            if pid in cn_nodes:
                sg = _grade_num(cn_nodes[pid].get("grade"))
                if sg is not None and sg > dg:
                    rev_grade.append((pid, sg, nid, dg))
    if rev_grade:
        errs.append(f"cn/ 存在逆年级先修依赖 {len(rev_grade)} 条 (样例: {rev_grade[:3]})")

    # Check D: cn/ vs cn-unified/ zero prerequisite drift
    drift = []
    for nid, cn_n in cn_nodes.items():
        if nid in uni_nodes:
            if set(cn_n.get("prerequisites") or []) != set(uni_nodes[nid].get("prerequisites") or []):
                drift.append(nid)
    if drift:
        errs.append(f"cn/ 与 cn-unified/ 先修关系漂移 {len(drift)} 个节点 (样例: {drift[:5]})")

    # Check E: 100% data/kp coverage for cn/ nodes
    kp_ids = {p.stem for p in (D / "kp").rglob("*.json")}
    missing_kp = sorted(set(cn_nodes) - kp_ids)
    if missing_kp:
        errs.append(f"cn/ 缺失 data/kp 文件 {len(missing_kp)} 个 (样例: {missing_kp[:5]})")

    # Check F: Bridge & equivalence files zero dangling IDs
    bridge_bad = []
    for bf in ("stage-bridges.json", "university-bridges.json", "cross-subject-bridges.json"):
        if (D / bf).exists():
            bp = j(bf)
            for item in bp.get("bridges") or []:
                if "target" in item and item["target"] not in cids:
                    bridge_bad.append((bf, "target", item["target"]))
                for s in (item.get("sources") or ([item["source"]] if "source" in item else [])):
                    if s not in cids:
                        bridge_bad.append((bf, "source", s))
    if (D / "curriculum-equivalences.json").exists():
        ep = j("curriculum-equivalences.json")
        for item in ep.get("equivalences") or []:
            for k in ("cn_id", "intl_id"):
                if item.get(k) not in cids:
                    bridge_bad.append(("curriculum-equivalences.json", k, item.get(k)))
    if bridge_bad:
        errs.append(f"桥接/等价映射文件存在悬空 ID {len(bridge_bad)} 处 (样例: {bridge_bad[:3]})")

    # 统计对比
    stats = {
        "canonical_edges": len(canon["edges"]), "km_edges": len(km["edges"]),
        "metadata_with_prereq": sum(1 for n in meta["nodes"] if n.get("prerequisites")),
        "metadata_with_next": sum(1 for n in meta["nodes"] if n.get("next_steps")),
        "metadata_with_related": sum(1 for n in meta["nodes"] if n.get("related_nodes")),
        "index_total": len(idx["nodes"]), "index_with_prereq": sum(1 for v in idx["nodes"].values() if v.get("prereq_ids")),
        "labels": len(labels.get("labels", {})), "overlay_nodes": len(ov["nodes"]),
        "domain_label_coverage": sum(1 for n in km["nodes"] if n["domain"] in labels.get("labels", {})) ,
        "km_nodes": len(km["nodes"]),
        "university_bridge_edges": km.get("stats", {}).get("universityBridgeEdges", 0),
        "sci_cross_edges": km.get("stats", {}).get("sciCrossEdges", 0),
        "cross_subject_edges": km.get("stats", {}).get("crossSubjectEdges", 0),
        "equivalent_edges": km.get("stats", {}).get("equivalentEdges", 0),
        "raw_tree_broken_refs": len(raw_broken),
        "dag_cycle_nodes": cyc_cnt,
        "cn_reverse_grade_edges": len(rev_grade),
        "cn_unified_drift_nodes": len(drift),
        "cn_kp_coverage": f"{len(cn_nodes) - len(missing_kp)}/{len(cn_nodes)}",
    }
    print(json.dumps(stats, ensure_ascii=False, indent=2))
    if errs:
        print("\n❌ 校验失败:"); [print("  -", e) for e in errs]
        return 1
    print("\n✅ 全部一致性校验通过")
    return 0

if __name__ == "__main__":
    sys.exit(main())
