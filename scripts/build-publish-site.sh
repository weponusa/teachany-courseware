#!/usr/bin/env bash
# 构建 teachany.cn / gh-pages 发布目录 _site/
# 约束：Cloudflare Pages 免费版 ≤ 20,000 文件；默认门禁 19,000 留余量。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="${1:-$ROOT/_site}"
MAX_FILES="${PUBLISH_MAX_FILES:-19000}"

COMMUNITY_EXCLUDES=(
  --exclude='remotion/'
  --exclude='*/assets/scripts/'
  --exclude='drafts/'
  --exclude='pending/'
  --exclude='archive/'
  --exclude='reading-academy/'
  --exclude='*.teachany'
  --exclude='.teachany-image-gen-probe.json'
  --exclude='section1.webp'
  --exclude='section2.webp'
  # 非运行时文件（只占配额，页面从不请求）：
  #   *.md 构建产物（PLAN.md/README.md）· knowledge-context.json 只被构建期 python 工具读取
  --exclude='*.md'
  --exclude='knowledge-context.json'
  # 开发残留（未被 index.html 引用，只白占 Cloudflare 文件配额）：
  #   *.pre-strip-upgrade.html 681 个 · *.legacy-messy.html · test-*.html
  # 注：index_en.html 是双语版本（qc-all-py.py 会检查），必须保留。
  --exclude='*.pre-strip-upgrade.html'
  --exclude='*.legacy-messy.html'
  --exclude='test-*.html'
  # TTS 音频由自建 CDN 分发（2026-10-09 起）：
  #   课件里 ./tts/xxx.mp3 引用已改为 https://audio.teachany.cn/<course>/tts/xxx.mp3，
  #   源站是 Cloudflare Pages 项目 teachany-audio（内容镜像 community/<course>/tts/）。
  #   所以 **/tts/** 不再进 _site —— 这是把全站文件数砍掉 ~42% 的关键一步（mp3 占全站 42%）。
  #   ⚠️ 历史：曾走 jsdelivr 的 gh/weponusa/teachany-audio，因该仓库 947MB 超
  #      jsdelivr 单包 50MB 上限而全站 403，已废弃，勿再改回。
  #   音频更新后需重新同步：见 audio/ 部署脚本（build-audio-dist.py + wrangler pages deploy）。
  --exclude='*/tts/'
  --exclude-from="$ROOT/.publish-excludes"
)

echo "📦 Building publish site → $OUT"
bash "$ROOT/scripts/verify-root-pages.sh"
rm -rf "$OUT"
mkdir -p "$OUT"

# 1. 社区课件（排除草稿/待审/归档/重复 reading-academy/打包文件）
rsync -a "${COMMUNITY_EXCLUDES[@]}" "$ROOT/community/" "$OUT/community/"

# 1b. 剔除资产里"已有 webp 孪生、且页面并未引用"的原始 png（纯构建中间产物）
#     仅在 index.html 不引用该 png 时才删，避免 404。
/usr/bin/env python3 - "$OUT/community" <<'PRUNE_PY'
import sys, pathlib
root = pathlib.Path(sys.argv[1])
removed = 0
for course in root.iterdir():
    if not course.is_dir():
        continue
    assets = course / 'assets'
    html = course / 'index.html'
    if not assets.is_dir() or not html.exists():
        continue
    body = html.read_text(encoding='utf-8', errors='ignore')
    for png in assets.glob('*.png'):
        if not png.with_suffix('.webp').exists():
            continue
        if png.name in body:          # 页面确实引用 png → 保留
            continue
        png.unlink()
        removed += 1
print(f"   🧹 剔除未引用的重复 png: {removed} 个")
PRUNE_PY

# 1c. reading-academy 不在发布目录里（1176 文件 / 39MB，排除以控配额），
#     但它在「其他知识」树上有节点、registry 里也有条目，树页面链接指向
#     /community/reading-academy/。补一个 1 文件的跳转桩避免 404 —— 实际入口是 read.teachany.cn。
if [ ! -f "$OUT/community/reading-academy/index.html" ]; then
  mkdir -p "$OUT/community/reading-academy"
  cat > "$OUT/community/reading-academy/index.html" <<'READING_STUB'
<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>魔法阅读学院 — TeachAny</title>
<meta http-equiv="refresh" content="0;url=https://read.teachany.cn/">
<link rel="canonical" href="https://read.teachany.cn/">
<script>location.replace('https://read.teachany.cn/');</script>
</head>
<body>
<p>正在跳转到 <a href="https://read.teachany.cn/">魔法阅读学院</a>…</p>
</body>
</html>
READING_STUB
  echo "   ↪ 已为 reading-academy 生成跳转桩（→ read.teachany.cn）"
fi

# 2. 站点公共资源
rsync -a --exclude='maps/physical/coastline/' --exclude='maps/physical/rivers/' --exclude='maps/physical/lakes/' "$ROOT/assets/" "$OUT/assets/"

# 3a. 重建内置知识精讲课件分片（9012 个占位/无课件节点的懒加载素材层）
#     data/lessons/ 已在 .gitignore 中；CI 与本地构建都由这一步生成后再 rsync，
#     保证发布内容始终与 data/course-materials/**、data/kp/** 两个本地权威源一致。
python3 "$ROOT/scripts/build-node-lessons.py"

# 3. 数据（排除 venv、断链、构建期资料；kp 卫星文件仅用于离线管线，站点读 trees/*.json）
rsync -a \
  --exclude='.venv/' \
  --exclude='history' \
  --exclude='geography' \
  --exclude='kp/' \
  --exclude='curriculum-sources/' \
  --exclude='kp/_backups/' \
  --exclude='unified/knowledge-layer.json' \
  "$ROOT/data/" "$OUT/data/"

# 4. 根级页面脚本（path/tree/index 等引用 ./scripts/，须随站发布）
mkdir -p "$OUT/scripts"
rsync -a \
  --include='*.js' \
  --include='*.css' \
  --exclude='*' \
  "$ROOT/scripts/" "$OUT/scripts/"

# 4b. learning-path.js 双份须一致（index 用 scripts/，path 用 assets/scripts/）
LP_A="$ROOT/scripts/learning-path.js"
LP_B="$ROOT/assets/scripts/learning-path.js"
if [ -f "$LP_A" ] && [ -f "$LP_B" ] && ! cmp -s "$LP_A" "$LP_B"; then
  echo "⚠️  learning-path.js 不一致，同步 scripts/ → assets/scripts/"
  cp "$LP_A" "$LP_B"
fi

# 4c. courseware-hub.js 双份须一致（tree 用 scripts/，pbl/knowledge-map/path 用 assets/scripts/）
CH_A="$ROOT/scripts/courseware-hub.js"
CH_B="$ROOT/assets/scripts/courseware-hub.js"
if [ -f "$CH_A" ] && [ -f "$CH_B" ] && ! cmp -s "$CH_A" "$CH_B"; then
  echo "⚠️  courseware-hub.js 不一致，同步 scripts/ → assets/scripts/"
  cp "$CH_A" "$CH_B"
fi

# 5. 根级页面与索引
touch "$OUT/.nojekyll"
for f in \
  404.html index.html courseware-registry.json registry.json registry-v2.json \
   commercial-license.html pbl.html tree.html knowledge-map.html path.html node-lesson.html \
   my.html license.html imported-course.html reading.html submissions.html
do
  if [ -f "$ROOT/$f" ]; then
    if [[ "$f" == *.html ]] && grep -q "location.replace('../../" "$ROOT/$f" 2>/dev/null; then
      echo "❌ $f 是 pbl-map/engine 跳转桩，不能作为站点根页面发布"
      exit 1
    fi
    cp "$ROOT/$f" "$OUT/"
  fi
done

# 5a. 教育百宝箱应用桌面（图标与各小应用 HTML，须与首页「🧰 百宝箱」菜单一并发布）
if [ -d "$ROOT/apps" ]; then
  rsync -a "$ROOT/apps/" "$OUT/apps/"
  echo "  ✅ apps/ 已带入发布目录（$(( $(find "$ROOT/apps" -type f | wc -l) )) 文件）"
fi

# 5b. 发布目录根页面不得含 pbl-map/engine 跳转桩
for f in tree.html knowledge-map.html path.html my.html pbl.html index.html commercial-license.html; do
  if [ -f "$OUT/$f" ] && grep -q "location.replace('../../" "$OUT/$f" 2>/dev/null; then
    echo "❌ 发布目录 $f 含跳转桩，构建中止"
    exit 1
  fi
done

# 6. Cloudflare Pages Functions（PBL API、LLM 中转等；须随 gh-pages 一并发布）
if [ -d "$ROOT/functions" ]; then
  rsync -a "$ROOT/functions/" "$OUT/functions/"
fi

# 7. Cloudflare 重定向（阅读学院已迁至 read.teachany.cn）与响应头（边缘缓存策略）
if [ -f "$ROOT/_redirects" ]; then
  cp "$ROOT/_redirects" "$OUT/"
fi
# _headers 决定 Cloudflare Pages 的缓存策略；缺了它全站 max-age=0、边缘不缓存
if [ -f "$ROOT/_headers" ]; then
  cp "$ROOT/_headers" "$OUT/"
  echo "  ✅ _headers 已带入发布目录（边缘缓存 + 安全头）"
fi

# 8. K12 PBL Map（pbl-map/ 目录或 ../finalpbl）
PBL_MAP_SRC="${PBL_MAP_SRC:-}"
if [ -z "$PBL_MAP_SRC" ]; then
  if [ -L "$ROOT/pbl-map" ]; then
    PBL_MAP_SRC="$(cd "$ROOT/pbl-map" && pwd -P 2>/dev/null || true)"
  elif [ -d "$ROOT/pbl-map" ]; then
    PBL_MAP_SRC="$ROOT/pbl-map"
  elif [ -d "$ROOT/../finalpbl" ]; then
    PBL_MAP_SRC="$(cd "$ROOT/../finalpbl" && pwd)"
  fi
fi
if [ -n "$PBL_MAP_SRC" ] && [ -d "$PBL_MAP_SRC" ]; then
  echo "📍 PBL Map ← $PBL_MAP_SRC"
  rsync -a \
    --exclude='engine' \
    --exclude='node_modules/' \
    --exclude='.git/' \
    "$PBL_MAP_SRC/" "$OUT/pbl-map/"
  # engine 在源目录可能是指向仓库根的 symlink，禁止 rm -rf（会误删站点根文件）
  if [ -L "$OUT/pbl-map/engine" ]; then
    rm -f "$OUT/pbl-map/engine"
  elif [ -d "$OUT/pbl-map/engine" ]; then
    rm -rf "$OUT/pbl-map/engine"
  fi
  mkdir -p "$OUT/pbl-map/engine"
  for page in index.html pbl.html tree.html knowledge-map.html path.html my.html; do
    printf '%s\n' \
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">' \
      "<script>location.replace('../../${page}'+location.search+location.hash);</script>" \
      "<link rel=\"canonical\" href=\"../../${page}\"></head>" \
      "<body><p>跳转中… <a href=\"../../${page}\">TeachAny</a></p></body></html>" \
      > "$OUT/pbl-map/engine/$page"
  done
else
  echo "⚠️ PBL Map 源目录未找到，跳过 pbl-map/"
fi

FILE_COUNT="$(find "$OUT" -type f | wc -l | tr -d ' ')"
SIZE="$(du -sh "$OUT" | cut -f1)"

echo "✅ _site built: ${FILE_COUNT} files, ${SIZE} (limit ${MAX_FILES})"
echo "Top-level:"
ls "$OUT"

if [ "$FILE_COUNT" -gt "$MAX_FILES" ]; then
  echo ""
  echo "❌ 发布文件数 ${FILE_COUNT} 超过门禁 ${MAX_FILES}（Cloudflare Pages 上限 20000）"
  echo "   请排除更多非运行时目录，或迁移大资源到 R2/CDN。"
  echo ""
  echo "文件数 TOP 目录："
  for d in community assets data; do
    if [ -d "$OUT/$d" ]; then
      c="$(find "$OUT/$d" -type f | wc -l | tr -d ' ')"
      echo "   $d: $c"
    fi
  done
  exit 1
fi

# 单文件大小门禁：Cloudflare Pages 单文件上限 25 MiB（26,214,400 字节），
# 超限会让整次 Pages 部署失败、线上静默停在旧版本（2026-12-27 大学层向量索引 26.18MiB 事故）。
# 超限文件请拆片（参考 node-embeddings-university.json 的 shards 清单）或外链 CDN。
OVERSIZE="$(find "$OUT" -type f -size +26214399c 2>/dev/null | head -20 || true)"
if [ -n "$OVERSIZE" ]; then
  echo ""
  echo "❌ 以下发布文件超过 Cloudflare Pages 单文件 25MiB 上限："
  echo "$OVERSIZE" | while read -r f; do
    sz="$(stat -f%z "$f" 2>/dev/null || stat -c%s "$f" 2>/dev/null || echo '?')"
    echo "   ${f#$OUT/}  ${sz} bytes"
  done
  echo "   请拆分为多个 <25MiB 分片（并加清单）或迁到 CDN。"
  exit 1
fi
