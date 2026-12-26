/* TeachAny 顶部导航「社区投稿」菜单：把投稿入口与分类展示聚合到同一菜单栏 */
(function(){
  "use strict";
  var CSS = [
    ".ta-community-menu{position:relative;display:inline-block}",
    ".ta-community-menu>button{font-family:inherit;font-size:13px;color:#94a3b8;background:transparent;",
    "  border:0;padding:6px 12px;border-radius:8px;cursor:pointer;transition:.15s;white-space:nowrap}",
    ".ta-community-menu>button:hover,.ta-community-menu.open>button{color:#fff;background:rgba(148,163,184,.12)}",
    ".ta-community-menu .ta-menu{display:none;position:absolute;right:0;top:calc(100% + 6px);min-width:260px;",
    "  background:#1e293b;border:1px solid rgba(148,163,184,.22);border-radius:12px;",
    "  box-shadow:0 16px 40px rgba(2,6,23,.55);padding:6px;z-index:999}",
    ".ta-community-menu:hover .ta-menu,.ta-community-menu.open .ta-menu{display:block}",
    ".ta-community-menu .ta-menu a{display:block;padding:10px 12px;border-radius:8px;color:#f8fafc;",
    "  text-decoration:none;font-size:13px;font-weight:700;background:transparent;line-height:1.45}",
    ".ta-community-menu .ta-menu a:hover{background:rgba(59,130,246,.2);color:#fff}",
    ".ta-community-menu .ta-menu small{display:block;color:#94a3b8;font-weight:400;font-size:11px;margin-top:3px}"
  ].join("");
  var style = document.createElement("style");
  style.textContent = CSS;
  document.head.appendChild(style);

  function init(){
    var nav = document.querySelector(".nav-links");
    if(!nav || nav.querySelector(".ta-community-menu")) return;
    var old = nav.querySelector('a[href="/submit"]');
    var el = document.createElement("div");
    el.className = "ta-community-menu";
    el.innerHTML =
      '<button type="button" aria-haspopup="true" aria-expanded="false">✍️ 社区投稿 ▾</button>' +
      '<div class="ta-menu">' +
        '<a href="/submissions.html#submitForm">✍️ 投稿入口<small>本页直接填写课件链接，自动挂到知识树</small></a>' +
        '<a href="/submissions.html#catalog">📁 分类展示<small>同页按学科浏览全部可用投稿课件</small></a>' +
      '</div>';
    if(old) nav.replaceChild(el, old); else nav.appendChild(el);
    var btn = el.querySelector("button");
    btn.addEventListener("click", function(e){
      e.stopPropagation();
      var open = el.classList.toggle("open");
      btn.setAttribute("aria-expanded", open ? "true" : "false");
    });
    document.addEventListener("click", function(e){
      if(!el.contains(e.target)){
        el.classList.remove("open");
        btn.setAttribute("aria-expanded", "false");
      }
    });
  }
  if(document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
