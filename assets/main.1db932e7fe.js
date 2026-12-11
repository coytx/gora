/* Gora landing: progressive enhancement only. The page reads and works without this script. */
(function () {
  "use strict";
  var doc = document.documentElement;
  var CFG = {};
  try { CFG = JSON.parse(document.getElementById("gora-config").textContent); } catch (e) {}
  var T = CFG.t || {};

  /* ---------- Analytics: a no-op until Plausible or Umami is loaded (both cookie-free). ---------- */
  function track(name, props) {
    props = props || {};
    try {
      if (typeof window.plausible === "function") window.plausible(name, { props: props });
      else if (window.umami && typeof window.umami.track === "function") window.umami.track(name, props);
    } catch (e) { /* analytics must never break the page */ }
    if (window.GORA_DEBUG) console.info("[track]", name, props);
  }
  window.track = track;

  /* ---------- OS and architecture ---------- */
  var ua = navigator.userAgent || "";
  var platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
  var isIOS = /iPhone|iPad|iPod/.test(ua) || (/Mac/.test(platform) && navigator.maxTouchPoints > 1);
  var os = isIOS ? "ios" : /Mac/i.test(platform) || /Mac OS X/.test(ua) ? "mac" : /Win/i.test(platform) ? "windows"
    : /Android/i.test(ua) ? "android" : /Linux|X11/i.test(platform) ? "linux" : "other";
  var arch = "unknown";
  doc.classList.add(os === "mac" ? "os-mac" : "os-other");
  if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
    navigator.userAgentData.getHighEntropyValues(["architecture"]).then(function (v) {
      if (v && v.architecture) arch = v.architecture === "arm" ? "arm64" : v.architecture === "x86" ? "x64" : v.architecture;
    }).catch(function () {});
  }
  /* The file for the visitor's system; null (Android, iPhone, other) keeps the link to the release page. */
  function downloadUrl() {
    var d = CFG.downloads || {};
    var key = os === "mac" ? (arch === "x64" ? "mac-x64" : "mac-arm64") : os === "windows" ? "win-x64" : os === "linux" ? "linux-x86_64" : "";
    return (key && d[key] && d[key].url) || null;
  }

  /* ---------- Latest release: the built page already links to a release; this keeps it current without a republish.
     Same name patterns as ASSET_PATTERNS in config.py. Any failure leaves the built links untouched. ---------- */
  (function () {
    var P = [["mac-arm64", /^Gora-.*-mac-arm64\.dmg$/], ["mac-arm64-zip", /^Gora-.*-mac-arm64\.zip$/], ["mac-x64", /^Gora-.*-mac-x64\.dmg$/],
      ["mac-x64-zip", /^Gora-.*-mac-x64\.zip$/], ["win-x64", /^Gora-Setup-.*-win-x64\.exe$/], ["win-portable", /^Gora-.*-portable-win-x64\.exe$/],
      ["linux-x86_64", /^Gora-.*-linux-x86_64\.AppImage$/], ["linux-deb", /^Gora-.*-linux-(amd64|x86_64)\.deb$/], ["sums", /^SHA256SUMS$/]];
    function key(n) { for (var i = 0; i < P.length; i++) if (P[i][1].test(n)) return P[i][0]; return null; }
    function each(sel, fn) { Array.prototype.forEach.call(document.querySelectorAll(sel), fn); }
    try {
      fetch("https://api.github.com/repos/coytx/gora/releases/latest", { headers: { Accept: "application/vnd.github+json" } })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (rel) {
          if (!rel || !rel.tag_name || !rel.assets) return;
          var a = {};
          rel.assets.forEach(function (x) { var k = key(x.name); if (k && !a[k]) a[k] = x; });
          if (!a["mac-arm64"] || !a["win-x64"] || !a["linux-x86_64"]) return;
          var ver = String(rel.tag_name).replace(/^v/, "");
          each("[data-ver]", function (el) { el.textContent = ver; });
          each("a[data-dl]", function (l) { var x = a[l.getAttribute("data-dl")]; if (x) { l.href = x.browser_download_url; l.textContent = x.name; } });
          each("[data-sha]", function (el) { var x = a[el.getAttribute("data-sha")]; if (x) el.textContent = String(x.digest || "").replace(/^sha256:/, ""); });
          each('a[href*="/coytx/gora/releases/tag/"]', function (l) { if (rel.html_url) l.href = rel.html_url; });
          for (var k in (CFG.downloads || {})) if (a[k]) CFG.downloads[k].url = a[k].browser_download_url;
        })
        .catch(function () {});
    } catch (e) {}
  })();

  /* ---------- Dialogs ---------- */
  var lastFocus = null;
  function openDialog(id) {
    var dlg = document.getElementById(id);
    if (!dlg || typeof dlg.showModal !== "function") { location.hash = "download"; return; }
    lastFocus = document.activeElement;
    dlg.showModal();
  }
  document.querySelectorAll("dialog").forEach(function (dlg) {
    dlg.addEventListener("click", function (e) { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener("close", function () { if (lastFocus && lastFocus.focus) lastFocus.focus(); });
    dlg.querySelectorAll("[data-close]").forEach(function (b) { b.addEventListener("click", function () { dlg.close(); }); });
  });

  /* ---------- Click handlers by data attribute ---------- */
  document.addEventListener("click", function (e) {
    var el = e.target.closest("[data-action]");
    if (!el) return;
    var action = el.getAttribute("data-action");
    var place = el.getAttribute("data-place") || "";
    if (action === "download") {
      track("download_click", { os: os, arch: arch, place: place });
      var url = downloadUrl();
      if (url) el.setAttribute("href", url);
    } else if (action === "platforms") {
      e.preventDefault();
      openDialog("dlg-platforms");
    } else if (action === "zoom") {
      var dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
      var src = (dark && el.getAttribute("data-full-dark")) || el.getAttribute("data-full-light");
      var zimg = document.querySelector("[data-zoom-img]");
      var inner = el.querySelector("img");
      if (!zimg || !src) return;
      zimg.src = src;
      zimg.alt = inner ? inner.alt : "";
      openDialog("dlg-zoom");
    } else if (action === "video") {
      var vid = document.querySelector("[data-video]");
      if (!vid) return;
      e.preventDefault();
      var sec = document.getElementById("video");
      if (sec) sec.scrollIntoView({ behavior: reduceMotion() ? "auto" : "smooth", block: "center" });
      var p = vid.play();
      if (p && p.catch) p.catch(function () {});
      vid.focus({ preventScroll: true });
    }
  });

  /* ---------- Demo video: play and progress events ---------- */
  function reduceMotion() { return window.matchMedia("(prefers-reduced-motion: reduce)").matches; }
  var demo = document.querySelector("[data-video]");
  if (demo) {
    var sent = {};
    demo.addEventListener("play", function () { if (!sent[0]) { sent[0] = 1; track("video_play", { progress: 0 }); } });
    demo.addEventListener("timeupdate", function () {
      if (!demo.duration) return;
      var pct = Math.floor((demo.currentTime / demo.duration) * 4) * 25;
      if (pct > 0 && !sent[pct]) { sent[pct] = 1; track("video_progress", { progress: pct }); }
    });
  }

  /* ---------- Mobile menu ---------- */
  var burger = document.querySelector(".burger");
  var nav = document.getElementById("site-nav");
  function setMenu(open) {
    if (!burger || !nav) return;
    burger.setAttribute("aria-expanded", String(open));
    burger.setAttribute("aria-label", open ? T.menuClose : T.menuOpen);
    nav.classList.toggle("is-open", open);
  }
  if (burger && nav) {
    burger.addEventListener("click", function () { setMenu(burger.getAttribute("aria-expanded") !== "true"); });
    nav.addEventListener("click", function (e) { if (e.target.closest("a")) setMenu(false); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && burger.getAttribute("aria-expanded") === "true") { setMenu(false); burger.focus(); }
    });
  }

  /* ---------- Feature tabs (WAI-ARIA tabs with automatic activation), one group per tablist ---------- */
  /* Tabs on wide screens; below 960px every section is shown in a row, so a tap never changes content off screen. */
  var wide = window.matchMedia("(min-width: 960px)");
  Array.prototype.slice.call(document.querySelectorAll('[role="tablist"]')).forEach(function (list) {
    var tabs = Array.prototype.slice.call(list.querySelectorAll('[role="tab"]'));
    if (!tabs.length) return;
    function selectTab(tab, focus) {
      tabs.forEach(function (t) {
        var on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        var p = document.getElementById(t.getAttribute("aria-controls"));
        if (p) p.hidden = !on;
      });
      if (focus) tab.focus();
    }
    function applyTabsMode() {
      var current = tabs.filter(function (t) { return t.getAttribute("aria-selected") === "true"; })[0] || tabs[0];
      if (wide.matches) { selectTab(current, false); return; }
      tabs.forEach(function (t) { var p = document.getElementById(t.getAttribute("aria-controls")); if (p) p.hidden = false; });
    }
    tabs.forEach(function (t, i) {
      t.addEventListener("click", function () { selectTab(t, false); });
      t.addEventListener("keydown", function (e) {
        var n = null;
        if (e.key === "ArrowDown" || e.key === "ArrowRight") n = tabs[(i + 1) % tabs.length];
        else if (e.key === "ArrowUp" || e.key === "ArrowLeft") n = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === "Home") n = tabs[0];
        else if (e.key === "End") n = tabs[tabs.length - 1];
        if (n) { e.preventDefault(); selectTab(n, true); }
      });
    });
    applyTabsMode();
    if (wide.addEventListener) wide.addEventListener("change", applyTabsMode); else if (wide.addListener) wide.addListener(applyTabsMode);
  });


  /* ---------- Cinema: hero tilt, story scenes, reveals, feature filter ---------- */
  var hasIO = "IntersectionObserver" in window;
  var tilt = document.querySelector("[data-tilt] .tilt");
  if (tilt && !reduceMotion()) {
    var fig = tilt.closest("[data-tilt]"), queued = false;
    var updTilt = function () {
      queued = false;
      var r = fig.getBoundingClientRect(), vh = window.innerHeight || 800;
      var p = (r.top - vh * 0.12) / (vh * 0.62);
      tilt.style.setProperty("--tilt", Math.max(0, Math.min(1, p)).toFixed(3));
    };
    window.addEventListener("scroll", function () { if (!queued) { queued = true; requestAnimationFrame(updTilt); } }, { passive: true });
    window.addEventListener("resize", updTilt);
    updTilt();
  }

  var steps = Array.prototype.slice.call(document.querySelectorAll("[data-step]"));
  if (steps.length && hasIO) {
    var frames = document.querySelectorAll("[data-frame]"), ticks = document.querySelectorAll("[data-tick]");
    var hudTc = document.querySelector("[data-hud-tc]");
    var setScene = function (n) {
      steps.forEach(function (s, i) { s.classList.toggle("is-on", i === n); });
      Array.prototype.forEach.call(frames, function (f, i) { f.classList.toggle("is-on", i === n); });
      Array.prototype.forEach.call(ticks, function (t, i) { t.classList.toggle("is-on", i === n); t.classList.toggle("is-past", i < n); });
      var tc = steps[n].querySelector(".tc");
      if (hudTc && tc) hudTc.textContent = tc.textContent;
    };
    var scene = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) setScene(+en.target.getAttribute("data-step")); });
    }, { rootMargin: "-48% 0px -48% 0px" });
    steps.forEach(function (s) { scene.observe(s); });
  }

  if (hasIO && !reduceMotion()) {
    var revealSel = ".section-head, .numbers li, .idx li, .idx-head, .card, .plan, .relay, .models-figure, .cmp-wrap, .points li, .faq details, .final > *, .pw, .arch-node, .spec, .tb-group, .ss-item";
    var targets = Array.prototype.slice.call(document.querySelectorAll(revealSel));
    var rio = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) { if (en.isIntersecting) { en.target.classList.add("in"); rio.unobserve(en.target); } });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    targets.forEach(function (el) {
      var sib = el.parentElement ? Array.prototype.indexOf.call(el.parentElement.children, el) : 0;
      el.style.setProperty("--d", (Math.min(sib, 6) * 0.06).toFixed(2) + "s");
      el.classList.add("reveal");
      rio.observe(el);
    });
  }

  var chips = Array.prototype.slice.call(document.querySelectorAll("[data-filter]"));
  var groups = Array.prototype.slice.call(document.querySelectorAll("[data-group]"));
  chips.forEach(function (c) {
    c.addEventListener("click", function () {
      var f = c.getAttribute("data-filter");
      chips.forEach(function (x) { x.setAttribute("aria-pressed", String(x === c)); });
      groups.forEach(function (g) {
        var show = f === "all" || g.getAttribute("data-group") === f;
        g.hidden = !show;
        if (show) g.querySelectorAll(".reveal").forEach(function (el) { el.classList.add("in"); });
      });
      track("features_filter", { group: f });
    });
  });


  var cmpBtns = Array.prototype.slice.call(document.querySelectorAll("[data-cmp]"));
  var cmpGroups = Array.prototype.slice.call(document.querySelectorAll("[data-cmp-group]"));
  function showCmp(key) {
    cmpBtns.forEach(function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-cmp") === key)); });
    cmpGroups.forEach(function (g) {
      var on = g.getAttribute("data-cmp-group") === key;
      g.hidden = !on;
      if (on) g.querySelectorAll(".reveal").forEach(function (el) { el.classList.add("in"); });
    });
  }
  if (cmpBtns.length) {
    cmpBtns.forEach(function (b) { b.addEventListener("click", function () { showCmp(b.getAttribute("data-cmp")); track("compare_group", { group: b.getAttribute("data-cmp") }); }); });
    showCmp(cmpBtns[0].getAttribute("data-cmp"));
  }


  /* Pointer, smoothed, for the hero depth */
  var pointer = { x: 0, y: 0, tx: 0, ty: 0 };
  window.addEventListener("pointermove", function (e) {
    pointer.tx = (e.clientX / (window.innerWidth || 1)) * 2 - 1;
    pointer.ty = (e.clientY / (window.innerHeight || 1)) * 2 - 1;
  }, { passive: true });

  /* Hero window follows the pointer; the chips in front of it move with their depth */
  if (tilt && !reduceMotion() && window.matchMedia("(hover: hover)").matches) {
    var heroEl = document.querySelector(".hero");
    (function loop() {
      pointer.x += (pointer.tx - pointer.x) * 0.04; pointer.y += (pointer.ty - pointer.y) * 0.04;
      tilt.style.setProperty("--px", pointer.x.toFixed(4));
      tilt.style.setProperty("--py", pointer.y.toFixed(4));
      if (heroEl) { heroEl.style.setProperty("--px", pointer.x.toFixed(4)); heroEl.style.setProperty("--py", pointer.y.toFixed(4)); }
      requestAnimationFrame(loop);
    })();
  }


  /* ---------- Live simulation: goal → plan → parallel agents → limit handover → question → merge ---------- */
  (function () {
    var root = document.querySelector("[data-sim]"), dataEl = document.getElementById("sim-data");
    if (!root || !dataEl) return;
    var D; try { D = JSON.parse(dataEl.textContent); } catch (e) { return; }
    var T = D.t, ru = doc.lang === "ru";
    var $ = function (sel) { return root.querySelector(sel); };
    var goalEl = $("[data-sim-goal]"), runBtn = $("[data-sim-run]"), lanesBox = $("[data-lanes]"), feedEl = $("[data-feed]");
    var askEl = $("[data-ask]"), agentEl = $("[data-agent-time]"), realEl = $("[data-real-time]"), svg = root.querySelector(".sim-edges");
    var graph = root.querySelector(".sim-graph");
    var nodes = {}; Array.prototype.forEach.call(root.querySelectorAll("[data-task]"), function (n) { nodes[n.getAttribute("data-task")] = n; });
    var engOf = {}, lanes = {}, state = "idle", t = 0, idx = 0, agentMin = 0, raf = 0, lastTs = 0, askTimer = null, answered = false;
    var RATE = 7.4; /* agent-minutes per real second per running agent */

    function fmtAgent(m) { var h = Math.floor(m / 60), mm = Math.floor(m % 60); return h + (ru ? " ч " : " h ") + (mm < 10 ? "0" : "") + mm + (ru ? " мин" : " min"); }
    function fmtReal(s) { s = Math.floor(s); return Math.floor(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60); }
    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

    function drawEdges() {
      if (!svg || !graph) return;
      var g = graph.getBoundingClientRect(); svg.setAttribute("viewBox", "0 0 " + g.width + " " + g.height);
      svg.setAttribute("width", g.width); svg.setAttribute("height", g.height);
      var html = "";
      D.tasks.forEach(function (task) {
        var to = nodes[task.id]; if (!to) return;
        task.deps.forEach(function (d) {
          var from = nodes[d]; if (!from) return;
          var a = from.getBoundingClientRect(), b = to.getBoundingClientRect();
          var x1 = a.left - g.left + a.width / 2, y1 = a.bottom - g.top, x2 = b.left - g.left + b.width / 2, y2 = b.top - g.top;
          var cls = to.classList.contains("is-run") || to.classList.contains("is-done") ? "on" : "";
          var vis = from.classList.contains("is-shown") && to.classList.contains("is-shown") ? "" : " hidden-e";
          html += '<path class="' + cls + vis + '" d="M' + x1 + "," + y1 + " C" + x1 + "," + (y1 + 22) + " " + x2 + "," + (y2 - 22) + " " + x2 + "," + y2 + '"/>';
        });
      });
      svg.innerHTML = html;
    }
    window.addEventListener("resize", drawEdges);

    function lane(id) {
      if (lanes[id]) return lanes[id];
      var idle = lanesBox.querySelector(".sim-idle"); if (idle) idle.remove();
      var L = el("div", "lane-t");
      var head = el("div", "lt-head");
      head.appendChild(el("i", "lt-dot"));
      head.appendChild(el("b", "lt-title", T.titles[id]));
      var badge = el("span", "lt-eng", T.engines[engOf[id]]); head.appendChild(badge);
      var task = D.tasks.filter(function (x) { return x.id === id; })[0];
      head.appendChild(el("code", "lt-br", task ? task.branch : ""));
      L.appendChild(head);
      var log = el("ol", "lt-log"); L.appendChild(log);
      lanesBox.insertBefore(L, lanesBox.firstChild);
      lanes[id] = { el: L, log: log, badge: badge };
      var all = lanesBox.querySelectorAll(".lane-t");
      if (all.length > 4) { var drop = lanesBox.querySelector(".lane-t.is-done:last-of-type") || all[all.length - 1]; drop.classList.add("is-gone"); setTimeout(function () { drop.remove(); }, 400); }
      return lanes[id];
    }
    function feed(text) {
      var li = el("li", "", text); feedEl.insertBefore(li, feedEl.firstChild);
      while (feedEl.children.length > 6) feedEl.lastChild.remove();
    }
    function meter(k, v) {
      var m = root.querySelector('[data-meter="' + k + '"]'); if (!m) return;
      m.querySelector("b").textContent = v + "%"; m.querySelector("u").style.width = v + "%";
      m.classList.toggle("is-full", v >= 100);
    }
    function ask(id) {
      var A = T.ask; askEl.innerHTML = ""; askEl.hidden = false; answered = false;
      askEl.appendChild(el("p", "ask-from", A.from));
      askEl.appendChild(el("p", "ask-q", A.q));
      askEl.appendChild(el("p", "ask-why", A.why));
      var row = el("div", "ask-row");
      [A.a1, A.a2].forEach(function (label) {
        var b = el("button", "btn btn-sm " + (label === A.a1 ? "btn-primary" : "btn-quiet"), label); b.type = "button";
        b.addEventListener("click", function () { answer(label, false); });
        row.appendChild(b);
      });
      askEl.appendChild(row);
      askTimer = setTimeout(function () { answer(A.a1, true); }, 6500);
    }
    function answer(label, auto) {
      if (answered) return; answered = true; clearTimeout(askTimer);
      askEl.innerHTML = ""; askEl.appendChild(el("p", "ask-done", (auto ? T.ask.auto : T.ask.picked) + ": " + label));
      feed((auto ? T.ask.auto : T.ask.picked) + ": " + label);
      setTimeout(function () { askEl.hidden = true; }, 2600);
    }
    function apply() {
      Object.keys(nodes).forEach(function (k) { nodes[k].classList.add("is-applied"); });
      lanesBox.innerHTML = "";
      var box = el("ol", "applied");
      D.tasks.forEach(function (task, i) {
        var li = el("li", ""); li.style.setProperty("--i", i);
        li.appendChild(el("i", "lt-dot"));
        li.appendChild(el("span", "", T.titles[task.id]));
        li.appendChild(el("code", "", task.branch));
        li.appendChild(el("em", "", T.apply));
        box.appendChild(li);
      });
      lanesBox.appendChild(box);
    }
    function exec(e) {
      var k = e[1], a = e[2], b = e[3];
      if (k === "plan") { Object.keys(nodes).forEach(function (id, i) { setTimeout(function () { nodes[id].classList.add("is-shown"); drawEdges(); }, i * 320); }); }
      else if (k === "start") { nodes[a].classList.add("is-run"); lane(a).el.classList.add("is-run"); drawEdges(); }
      else if (k === "line") { var L = lane(a), li = el("li", "", b); L.log.appendChild(li); while (L.log.children.length > 5) L.log.firstChild.remove(); }
      else if (k === "done") { nodes[a].classList.remove("is-run"); nodes[a].classList.add("is-done"); if (lanes[a]) { lanes[a].el.classList.remove("is-run"); lanes[a].el.classList.add("is-done"); } drawEdges(); }
      else if (k === "feed") feed(a);
      else if (k === "meter") meter(a, b);
      else if (k === "switch") {
        engOf[a] = b; var n = nodes[a]; n.setAttribute("data-eng", b); n.classList.add("is-moved");
        n.querySelector("[data-eng-label]").textContent = T.engines[b];
        if (lanes[a]) { lanes[a].badge.textContent = T.engines[b]; lanes[a].el.classList.add("is-moved"); }
      }
      else if (k === "ask") ask(a);
      else if (k === "apply") apply();
      else if (k === "summary") root.classList.add("is-summary");
    }
    function running() { return root.querySelectorAll(".sn.is-run").length; }
    function tick(ts) {
      var dt = lastTs ? Math.min(0.1, (ts - lastTs) / 1000) : 0; lastTs = ts;
      if (state === "typing") {
        t += dt; var full = goalEl.getAttribute("data-text"), n = Math.min(full.length, Math.floor(t / 2.2 * full.length));
        goalEl.textContent = full.slice(0, n);
        if (n >= full.length) { state = "run"; t = 2.3; }
      } else if (state === "run") {
        t += dt; agentMin += dt * running() * RATE;
        while (idx < D.events.length && D.events[idx][0] <= t) exec(D.events[idx++]);
        agentEl.textContent = fmtAgent(agentMin); realEl.textContent = fmtReal(t);
        if (idx >= D.events.length) { state = "done"; root.classList.add("is-end"); runBtn.textContent = T.again; agentEl.textContent = fmtAgent(Math.max(agentMin, 680)); }
      }
      if (state === "typing" || state === "run") raf = requestAnimationFrame(tick);
    }
    function reset() {
      cancelAnimationFrame(raf); clearTimeout(askTimer);
      t = 0; idx = 0; agentMin = 0; lastTs = 0; lanes = {}; engOf = {};
      D.tasks.forEach(function (x) { engOf[x.id] = x.eng; });
      Object.keys(nodes).forEach(function (k) {
        var n = nodes[k]; n.className = "sn"; var task = D.tasks.filter(function (x) { return x.id === k; })[0];
        n.setAttribute("data-eng", task.eng); n.querySelector("[data-eng-label]").textContent = T.engines[task.eng];
      });
      lanesBox.innerHTML = ""; lanesBox.appendChild(el("p", "sim-idle", T.idle));
      feedEl.innerHTML = ""; askEl.hidden = true; root.classList.remove("is-summary", "is-end");
      ["cc", "cx", "km"].forEach(function (k) { meter(k, k === "cc" ? 38 : k === "cx" ? 18 : 6); });
      agentEl.textContent = fmtAgent(0); realEl.textContent = "0:00"; goalEl.textContent = "";
      drawEdges();
    }
    function play() { reset(); state = "typing"; runBtn.textContent = T.run; root.classList.add("is-live"); raf = requestAnimationFrame(tick); track("sim_run", {}); }
    runBtn.addEventListener("click", play);
    reset();
    if (reduceMotion()) {
      goalEl.textContent = goalEl.getAttribute("data-text"); state = "done";
      D.events.forEach(function (e) { if (e[1] !== "ask" && e[1] !== "plan") exec(e); });
      Object.keys(nodes).forEach(function (k) { nodes[k].classList.add("is-shown"); }); drawEdges(); runBtn.textContent = T.again;
      return;
    }
    if (hasIO) {
      var once = new IntersectionObserver(function (en) { if (en[0].isIntersecting && state === "idle") { play(); once.disconnect(); } }, { threshold: 0.45 });
      once.observe(root);
    }
  })();


  /* ---------- Film: a day with Gora re-enacted live (Mac + phone, cursor, time-lapse clock, realistic limits) ---------- */
  (function () {
    var frame = document.querySelector("[data-film]"), dataEl = document.getElementById("film-data");
    if (!frame || !dataEl) return;
    var F; try { F = JSON.parse(dataEl.textContent); } catch (e) { return; }
    var stage = frame.querySelector("[data-stage]"), q = function (sel) { return stage.querySelector(sel); };
    var cursor = q("[data-cursor]"), msgs = q("[data-msgs]"), comp = q("[data-comp]"), compText = q("[data-comp-text]");
    var mac = q("[data-mac]"), toastEl = q("[data-toast]"), endEl = q("[data-end]"), clockEl = q("[data-clock]"), dayEl = q("[data-day]"), pclock = q("[data-pclock]");
    var poff = q("[data-poff]"), pchats = stage.querySelector(".p-chats"), pthread = q("[data-pthread]"), pcomp = q("[data-pcomp]"), pcompText = q("[data-pcomp-text]");
    var pnotif = q("[data-pnotif]"), pask = q("[data-pask]");
    var scale = 1, timers = [], raf = 0, t0 = 0, playing = false, answered = false, cards = {};
    function fit() {
      var w = frame.clientWidth, narrow = w < 720;
      frame.classList.toggle("is-narrow", narrow);
      scale = w / (narrow ? 600 : 1200);
      stage.style.transform = "scale(" + scale + ")";
    }
    fit(); window.addEventListener("resize", fit);
    function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
    function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }

    /* time-lapse: real seconds → minutes since Tuesday 00:00; limits follow a realistic curve over the day */
    var CK = [[0, 545], [3, 552], [9, 600], [11, 640], [15, 725], [19, 810], [22, 890], [25, 940], [28, 990], [30, 1020], [32, 1120], [35, 1560], [38, 1920], [42, 1926]];
    var MC = { cc: [[0, 12], [3, 14], [9, 30], [15, 52], [19, 68], [22, 85], [24.8, 100], [29.95, 100], [30, 4], [42, 9]],
               cx: [[0, 6], [9, 9], [25, 12], [28, 26], [35, 40], [42, 43]], km: [[0, 3], [15, 11], [28, 19], [42, 22]] };
    function lerpK(K, t) {
      if (t <= K[0][0]) return K[0][1];
      for (var i = 1; i < K.length; i++) if (t <= K[i][0]) { var a = K[i - 1], b = K[i]; return a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]); }
      return K[K.length - 1][1];
    }
    function hhmm(m) { m = Math.floor(m) % 1440; var h = Math.floor(m / 60), mm = m % 60; return (h < 10 ? "0" : "") + h + ":" + (mm < 10 ? "0" : "") + mm; }
    function setMeters(t) {
      ["cc", "cx", "km"].forEach(function (k) {
        var v = Math.round(lerpK(MC[k], t)), m = q('[data-mt="' + k + '"]');
        m.querySelector("u").style.width = v + "%"; m.querySelector("b").textContent = v + "%"; m.classList.toggle("is-full", v >= 100);
      });
    }
    var sm = { x: 0, y: 0 };
    function frameLoop(ts) {
      var t = (ts - t0) / 1000, m = lerpK(CK, t);
      clockEl.textContent = hhmm(m); pclock.textContent = hhmm(m); dayEl.textContent = F.days[m >= 1440 ? 1 : 0];
      setMeters(t);
      if (typeof pointer !== "undefined") { sm.x += (pointer.tx - sm.x) * 0.05; sm.y += (pointer.ty - sm.y) * 0.05; stage.style.setProperty("--px", sm.x.toFixed(3)); stage.style.setProperty("--py", sm.y.toFixed(3)); }
      if (playing) raf = requestAnimationFrame(frameLoop);
    }

    /* cursor and typing */
    function moveTo(target, dur) {
      if (!target) return;
      var r = target.getBoundingClientRect(), sr = stage.getBoundingClientRect();
      var x = (r.left - sr.left + r.width * 0.5) / scale, y = (r.top - sr.top + r.height * 0.6) / scale;
      cursor.classList.add("is-on");
      cursor.style.transition = "transform " + (dur || 0.9) + "s cubic-bezier(0.65, 0, 0.35, 1), opacity 0.4s";
      cursor.style.transform = "translate(" + x + "px," + y + "px)";
    }
    function click() { cursor.classList.remove("is-click"); void cursor.offsetWidth; cursor.classList.add("is-click"); }
    function typeInto(node, box, text, dur, done) {
      var n = 0, steps = text.length, every = Math.max(12, (dur * 1000) / steps);
      box.classList.add("is-typing", "has-text");
      var h = setInterval(function () { n++; node.textContent = text.slice(0, n); if (n >= steps) { clearInterval(h); box.classList.remove("is-typing"); if (done) done(); } }, every);
      timers.push({ i: h });
    }
    function at(sec, fn) { timers.push({ t: setTimeout(fn, sec * 1000) }); }
    function toast(text, warn, ms) {
      toastEl.textContent = text; toastEl.classList.toggle("is-warn", !!warn); toastEl.classList.add("is-on");
      at((ms || 3200) / 1000 + 0, function () {}); setTimeout(function () { toastEl.classList.remove("is-on"); }, ms || 3200);
    }
    function addMsg(node) { msgs.appendChild(node); while (msgs.children.length > 6) msgs.firstChild.remove(); return node; }

    /* board */
    function count() { ["run", "ask", "done"].forEach(function (c) { var col = q('[data-col="' + c + '"]'); col.querySelector("b").textContent = col.querySelectorAll(".bc").length; }); }
    function addCard(key, col, eng, extra) {
      var c = el("li", "bc" + (extra ? " " + extra : ""), "<b>" + esc(F.tasks[key]) + "</b><em>" + esc(F.engines[eng]) + "</em><i></i>");
      q('[data-col="' + col + '"] ul').appendChild(c); cards[key] = c; count(); return c;
    }
    function moveCard(key, col) { var c = cards[key]; if (!c) return; c.classList.remove("is-queued", "is-new"); c.style.animation = "none"; void c.offsetWidth; c.style.animation = "";
      q('[data-col="' + col + '"] ul').appendChild(c); count(); }

    function reset() {
      timers.forEach(function (h) { clearTimeout(h.t); clearInterval(h.i); }); timers = []; cancelAnimationFrame(raf);
      msgs.innerHTML = ""; compText.textContent = ""; comp.classList.remove("has-text", "is-typing");
      stage.querySelectorAll(".m-col ul").forEach(function (u) { u.innerHTML = ""; }); cards = {}; count();
      mac.classList.remove("is-asleep"); toastEl.classList.remove("is-on"); endEl.classList.remove("is-on");
      poff.className = "p-off"; pchats.style.display = ""; pthread.innerHTML = ""; pcomp.classList.remove("is-on", "is-typing"); pcompText.textContent = "";
      pnotif.classList.remove("is-on"); pask.classList.remove("is-on"); pask.innerHTML = ""; answered = false;
      cursor.classList.remove("is-on"); cursor.style.transition = "none"; cursor.style.transform = "translate(560px,420px)";
      clockEl.textContent = "09:05"; pclock.textContent = "09:05"; dayEl.textContent = F.days[0]; setMeters(0);
    }
    function answer(i, auto) {
      if (answered) return; answered = true;
      var b = pask.querySelectorAll("button")[i]; if (b) b.classList.add("is-tap");
      setTimeout(function () {
        pask.classList.remove("is-on");
        var bubble = el("div", "mm mm-user", esc(F.ask_a[i])); pthread.appendChild(bubble);
        moveCard("ship", "run");
        addMsg(el("div", "mm mm-user", "<small>" + esc(F.answered) + "</small>" + esc(F.ask_a[i])));
      }, 350);
    }
    function play() {
      reset(); playing = true; frame.classList.add("is-started", "is-playing"); t0 = performance.now(); raf = requestAnimationFrame(frameLoop);
      var planKeys = [["pay", "cx", ""], ["ship", "km", ""], ["rate", "cc", ""], ["load", "cc", "is-queued"], ["notes", "km", "is-queued"]];
      /* 09:12 the request from the Mac */
      at(0.4, function () { moveTo(comp, 1.1); });
      at(1.6, function () { click(); typeInto(compText, comp, F.goal, 2.2); });
      at(4.1, function () { moveTo(q("[data-send]"), 0.4); });
      at(4.6, function () { click(); addMsg(el("div", "mm mm-user", esc(F.goal))); compText.textContent = ""; comp.classList.remove("has-text"); addMsg(el("div", "mm mm-think", esc(F.thinking))); });
      at(5.8, function () {
        var think = msgs.querySelector(".mm-think"); if (think) think.remove();
        var rows = planKeys.map(function (p, i) { return "<li><s>" + (i < 3 ? 1 : i < 4 ? 2 : 3) + "</s>" + esc(F.tasks[p[0]]) + "<em>" + esc(F.engines[p[1]]) + "</em></li>"; }).join("");
        addMsg(el("div", "mm mm-card", "<h5>" + esc(F.plan_title) + "</h5><ol>" + rows + "</ol><span class='mm-run' data-runall>" + esc(F.run_all) + "</span>"));
      });
      at(6.7, function () { moveTo(q("[data-runall]"), 0.8); });
      at(7.6, function () {
        click(); var b = q("[data-runall]"); if (b) b.classList.add("is-pressed");
        planKeys.forEach(function (p, i) { at(i * 0.18, function () { addCard(p[0], "run", p[1], p[2]); }); });
        toast(F.started);
      });
      at(8.8, function () { moveTo(mac.querySelector(".m-board"), 1.2); });
      at(10.0, function () { cursor.classList.remove("is-on"); });
      /* 10:40 a task from the phone, on the way */
      at(10.5, function () { poff.classList.add("is-awake"); });
      at(11.0, function () { pchats.style.display = "none"; pcomp.classList.add("is-on"); typeInto(pcompText, pcomp, F.phone_msg, 1.5); });
      at(12.8, function () {
        pthread.appendChild(el("div", "mm mm-user", esc(F.phone_msg))); pcomp.classList.remove("is-on"); pcompText.textContent = "";
        addMsg(el("div", "mm mm-user", "<small>" + esc(F.from_phone) + "</small>" + esc(F.phone_msg)));
        addCard("search", "run", "lq", "is-new");
      });
      at(14.0, function () { poff.classList.remove("is-awake"); });
      /* 12:05 a money question goes to the phone */
      at(14.8, function () {
        moveCard("ship", "ask"); poff.classList.add("is-awake");
        pnotif.innerHTML = "<small><span>" + esc(F.notif_app) + "</span><span>" + esc(clockEl.textContent) + "</span></small><b>" + esc(F.ask_title) + "</b>" + esc(F.ask_q);
        pnotif.classList.add("is-on");
      });
      at(16.0, function () {
        pnotif.classList.remove("is-on");
        pask.innerHTML = "<small>" + esc(F.ask_title) + "</small><p>" + esc(F.ask_q) + "</p><em>" + esc(F.ask_hint) + "</em><div class='row'><button type='button' tabindex='-1'>" +
          esc(F.ask_a[0]) + "</button><button type='button' tabindex='-1'>" + esc(F.ask_a[1]) + "</button></div>";
        pask.querySelectorAll("button").forEach(function (b, i) { b.addEventListener("click", function () { answer(i, false); track("film_answer", { a: i }); }); });
        pask.classList.add("is-on");
      });
      at(18.4, function () { answer(0, true); });
      at(19.4, function () { poff.classList.remove("is-awake"); });
      /* 13:30 a result lands with Undo */
      at(19.6, function () {
        moveCard("pay", "done");
        addMsg(el("div", "mm mm-card", "<h5>" + esc(F.result_title) + "</h5><div class='mm-res'><figure>" + esc(F.before) + "<i></i><i class='short'></i><i></i></figure><figure>" +
          esc(F.after) + "<i></i><i class='short'></i><i class='btn-pay'></i></figure></div><p class='mm-meta'>" + esc(F.result_meta) + "</p><span class='mm-undo'>" + esc(F.undo) + "</span>"));
      });
      at(22.4, function () { moveCard("search", "done"); });
      /* 15:40 the Claude 5-hour window runs out after hours of parallel work */
      at(24.9, function () {
        toast(F.limit_toast, true, 4200);
        var c = cards.rate; if (c) { c.querySelector("em").textContent = F.engines.cx; c.classList.add("is-moved"); }
      });
      at(27.6, function () { moveCard("rate", "done"); moveCard("ship", "done"); });
      at(28.2, function () { var c = cards.load; if (c) c.classList.remove("is-queued"); });
      /* 18:40 the Mac sleeps, the server keeps going */
      at(32.0, function () { mac.classList.add("is-asleep"); });
      at(35.0, function () {
        moveCard("load", "done"); var n = cards.notes; if (n) n.classList.remove("is-queued");
        poff.className = "p-off is-awake is-night";
        pnotif.innerHTML = "<small><span>" + esc(F.notif_app) + "</span><span>02:00</span></small><b>" + esc(F.night) + "</b>"; pnotif.classList.add("is-on");
      });
      at(36.6, function () { pnotif.classList.remove("is-on"); moveCard("notes", "done"); poff.className = "p-off"; });
      /* 08:00 the morning summary */
      at(38.0, function () {
        poff.className = "p-off is-awake";
        pnotif.innerHTML = "<small><span>" + esc(F.notif_app) + "</span><span>08:00</span></small><b>" + esc(F.morning_title) + "</b>" + esc(F.morning); pnotif.classList.add("is-on");
      });
      at(40.6, function () { endEl.classList.add("is-on"); });
      at(42.0, function () { playing = false; frame.classList.remove("is-playing"); });
      track("film_play", {});
    }
    frame.querySelector("[data-play]").addEventListener("click", play);
    q("[data-again]").addEventListener("click", play);
    reset();
    if (!reduceMotion() && hasIO) {
      var once = new IntersectionObserver(function (en) { if (en[0].isIntersecting) { play(); once.disconnect(); } }, { threshold: 0.5 });
      once.observe(frame);
    }
  })();


  /* ---------- Reel: real screen recording; chapters follow the playback, click to seek ---------- */
  (function () {
    var v = document.querySelector("[data-reel]"), list = document.querySelector("[data-reel-ch]");
    if (!v || !list) return;
    var marks = list.getAttribute("data-marks").split(" ").map(Number), items = list.querySelectorAll("li");
    var tiltEl = document.querySelector("[data-reel-tilt]");
    list.addEventListener("click", function (e) {
      var b = e.target.closest("[data-seek]"); if (!b) return;
      v.currentTime = +b.getAttribute("data-seek") + 0.05; var p = v.play(); if (p && p.catch) p.catch(function () {});
      track("reel_seek", { t: b.getAttribute("data-seek") });
    });
    function update() {
      var t = v.currentTime, d = v.duration || 47.5;
      for (var i = 0; i < marks.length; i++) {
        var a = marks[i], b = marks[i + 1] || d, on = t >= a && t < b;
        items[i].classList.toggle("is-on", on);
        items[i].querySelector("u").style.width = (on ? Math.min(100, (t - a) / (b - a) * 100) : t >= b ? 100 : 0) + "%";
      }
      if (tiltEl && typeof pointer !== "undefined") {
        var r = tiltEl.getBoundingClientRect(), vh = window.innerHeight || 800;
        tiltEl.style.setProperty("--tilt", Math.max(0, Math.min(1, (r.top - vh * 0.1) / (vh * 0.7))).toFixed(3));
        tiltEl.style.setProperty("--px", (pointer.x || 0).toFixed(3)); tiltEl.style.setProperty("--py", (pointer.y || 0).toFixed(3));
      }
      requestAnimationFrame(update);
    }
    requestAnimationFrame(update);
    if (hasIO && !reduceMotion()) new IntersectionObserver(function (en) {
      if (en[0].isIntersecting) { var p = v.play(); if (p && p.catch) p.catch(function () {}); } else v.pause();
    }, { threshold: 0.35 }).observe(v);
  })();

  /* Current section in the header navigation */
  var navLinks = Array.prototype.slice.call(document.querySelectorAll('#site-nav a[href^="#"]'));
  if (navLinks.length && "IntersectionObserver" in window) {
    var byId = {};
    navLinks.forEach(function (a) { byId[a.getAttribute("href").slice(1)] = a; });
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (en) {
        var a = byId[en.target.id];
        if (!a) return;
        if (en.isIntersecting) {
          navLinks.forEach(function (x) { x.removeAttribute("aria-current"); });
          a.setAttribute("aria-current", "true");
        } else if (a.getAttribute("aria-current")) a.removeAttribute("aria-current");
      });
    }, { rootMargin: "-45% 0px -50% 0px" });
    Object.keys(byId).forEach(function (id) { var el = document.getElementById(id); if (el) spy.observe(el); });
  }

  /* A link to a question (#unsigned) opens it. */
  function openFaq() {
    var el = location.hash.length > 1 && document.getElementById(location.hash.slice(1));
    if (el && el.tagName === "DETAILS") { el.open = true; el.scrollIntoView(); }
  }
  window.addEventListener("hashchange", openFaq);
  openFaq();
})();
