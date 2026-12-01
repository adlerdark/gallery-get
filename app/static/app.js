"use strict";
const $ = (s, el = document) => el.querySelector(s);
const GROUPS = {
  direct: { title: "Linked full-size images", hint: "Thumbnails that link straight to an image file — these are the gallery photos." },
  linked: { title: "Linked pages", hint: "Thumbnails that link to another page: an image-host viewer page (resolve to find the full image) or a related gallery (usually leave these unselected)." },
  inline: { title: "Other images on the page", hint: "Images not wrapped in a link, at the largest size the page offers." },
};

const state = { scan: null, items: [], selected: new Set(), last: null, settings: null, job: null, order: [] };

const api = async (path, opts = {}) => {
  const r = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.detail || `HTTP ${r.status}`);
  return data;
};
const proxied = (u) => `/api/proxy?u=${encodeURIComponent(u)}&r=${encodeURIComponent(state.scan?.url || "")}`;
const fileName = (u) => { try { return decodeURIComponent(new URL(u).pathname.split("/").pop()) || u; } catch { return u; } };
const setStatus = (msg, err = false) => { const s = $("#status"); s.textContent = msg || ""; s.className = "status" + (err ? " err" : ""); };
const fmtBytes = (n) => n > 1e9 ? (n / 1e9).toFixed(2) + " GB" : n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.round(n / 1e3) + " KB";

// ── settings ────────────────────────────────────────────────────────────────
const TEXT_SETTINGS = ["save_mode", "zip_template", "folder_template", "filename_mode", "on_exists", "concurrency", "user_agent"];
const mode = () => $("#mode").value;
function applyMode(fromSettings = true) {
  if (fromSettings) $("#mode").value = state.settings.save_mode === "browser" ? "zip" : state.settings.save_mode;
  $("#zip-box").hidden = mode() !== "zip";
  $("#server-box").hidden = mode() !== "server";
}
$("#mode").onchange = () => applyMode(false);
async function loadSettings() {
  state.settings = await api("/api/settings");
  applyMode();
  $("#root-label").textContent = state.settings.download_root.replace(/\/?$/, "/");
  $("#set-root").textContent = state.settings.download_root;
}
$("#settings-btn").onclick = () => {
  const f = $("#settings-form"), s = state.settings;
  for (const k of TEXT_SETTINGS) f.elements[k].value = s[k];
  f.elements.zip_subfolder.checked = !!s.zip_subfolder;
  for (const g of Object.keys(GROUPS)) f.elements["sg_" + g].checked = s.select_groups.includes(g);
  $("#settings-dlg").showModal();
};
$("#settings-dlg").addEventListener("close", async () => {
  if ($("#settings-dlg").returnValue !== "save") return;
  const f = $("#settings-form"), body = {};
  for (const k of TEXT_SETTINGS) body[k] = f.elements[k].value;
  body.zip_subfolder = f.elements.zip_subfolder.checked;
  body.select_groups = Object.keys(GROUPS).filter((g) => f.elements["sg_" + g].checked);
  try { state.settings = await api("/api/settings", { method: "PUT", body: JSON.stringify(body) }); applyMode(); setStatus("Settings saved."); }
  catch (e) { setStatus("Could not save settings: " + e.message, true); }
});

// ── scanning ────────────────────────────────────────────────────────────────
$("#scan-form").onsubmit = (e) => { e.preventDefault(); scan($("#url").value); };

async function scan(url) {
  $("#scan-btn").disabled = true;
  setStatus("Scanning…");
  try {
    const res = await api("/api/scan", { method: "POST", body: JSON.stringify({ url }) });
    state.scan = res;
    state.items = res.items;
    state.selected = new Set(res.items.filter((i) => state.settings.select_groups.includes(i.group)).map((i) => i.id));
    state.last = null;
    $("#folder").value = res.folder;
    $("#zipname").value = res.zip_name;
    history.replaceState(null, "", "/?url=" + encodeURIComponent(url));
    render();
    const n = (g) => res.items.filter((i) => i.group === g).length;
    setStatus(res.items.length ? `Found ${n("direct")} linked full-size, ${n("linked")} linked pages, ${n("inline")} other images.`
      : "No images found. The page may build its gallery with JavaScript — the Firefox extension will handle those.");
  } catch (e) {
    setStatus(e.message, true);
  } finally {
    $("#scan-btn").disabled = false;
  }
}

// ── rendering ───────────────────────────────────────────────────────────────
function render() {
  $("#empty").hidden = true;
  $("#results").hidden = false;
  $("#bar").hidden = false;
  $("#page-title").textContent = state.scan.title || "(untitled)";
  $("#page-site").textContent = state.scan.site;
  const wrap = $("#groups");
  wrap.innerHTML = "";
  state.order = [];
  for (const [g, meta] of Object.entries(GROUPS)) {
    const items = state.items.filter((i) => i.group === g);
    if (!items.length) continue;
    const sec = document.createElement("section");
    sec.className = "group";
    sec.innerHTML = `<div class="group-head"><h2>${meta.title} <span class="muted">(${items.length})</span></h2>
      <button class="ghost small" data-a="all">All</button><button class="ghost small" data-a="none">None</button>
      <button class="ghost small" data-a="invert">Invert</button>
      ${g === "linked" ? '<button class="small" data-a="resolve">Resolve full-size</button>' : ""}
      <span class="hint">${meta.hint}</span></div><div class="grid"></div>`;
    sec.querySelectorAll("[data-a]").forEach((b) => b.onclick = () => groupAction(g, b.dataset.a, b));
    const grid = $(".grid", sec);
    for (const it of items) { state.order.push(it.id); grid.appendChild(tile(it)); }
    wrap.appendChild(sec);
  }
  updateCount();
}

function tile(it) {
  const t = document.createElement("div");
  t.className = "tile" + (state.selected.has(it.id) ? " sel" : "") + (it.full ? "" : " unresolved");
  t.dataset.id = it.id;
  const label = it.full ? fileName(it.full) + (it.size ? ` · ${it.size}` : "") : "page: " + fileName(it.page);
  t.innerHTML = `<img loading="lazy" referrerpolicy="no-referrer" alt=""><span class="check"></span>
    <span class="zoom" title="Preview full-size">⤢</span><span class="meta"></span><span class="badge"></span>`;
  const img = $("img", t);
  img.src = it.thumb;
  img.onerror = () => { if (!img.dataset.p) { img.dataset.p = 1; img.src = proxied(it.thumb); } };
  $(".meta", t).textContent = label;
  t.title = it.full || it.page;
  t.onclick = (e) => {
    if (e.target.classList.contains("zoom")) return preview(it);
    toggle(it.id, e.shiftKey);
  };
  return t;
}

function toggle(id, range) {
  const on = !state.selected.has(id);
  if (range && state.last !== null) {
    const a = state.order.indexOf(state.last), b = state.order.indexOf(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const target = state.selected.has(state.last);
    for (const x of state.order.slice(lo, hi + 1)) target ? state.selected.add(x) : state.selected.delete(x);
  } else {
    on ? state.selected.add(id) : state.selected.delete(id);
  }
  state.last = id;
  refreshSel();
}

function refreshSel() {
  document.querySelectorAll(".tile").forEach((t) => t.classList.toggle("sel", state.selected.has(+t.dataset.id)));
  updateCount();
}
function updateCount() {
  $("#sel-count").textContent = `${state.selected.size} selected`;
  $("#dl-btn").disabled = !state.selected.size || !!state.job;
}

async function groupAction(g, action, btn) {
  const ids = state.items.filter((i) => i.group === g).map((i) => i.id);
  if (action === "all") ids.forEach((i) => state.selected.add(i));
  if (action === "none") ids.forEach((i) => state.selected.delete(i));
  if (action === "invert") ids.forEach((i) => state.selected.has(i) ? state.selected.delete(i) : state.selected.add(i));
  if (action === "resolve") {
    btn.disabled = true;
    await resolveItems(state.items.filter((i) => i.group === g && !i.full));
    btn.disabled = false;
    return render();
  }
  refreshSel();
}

async function resolveItems(items) {
  if (!items.length) return;
  setStatus(`Resolving ${items.length} linked pages…`);
  const res = await api("/api/resolve", { method: "POST",
    body: JSON.stringify({ pages: items.map((i) => i.page), referer: state.scan.url }) });
  const byPage = new Map(res.results.map((r) => [r.page, r]));
  let ok = 0;
  for (const it of items) {
    const r = byPage.get(it.page);
    if (r?.full) { it.full = r.full; ok++; }
  }
  setStatus(`Resolved ${ok} of ${items.length} linked pages.` + (ok < items.length ? " Unresolved ones are skipped when downloading." : ""));
}

function preview(it) {
  const lb = $("#lightbox"), img = $("img", lb);
  img.onerror = () => { if (!img.dataset.p) { img.dataset.p = 1; img.src = proxied(it.full || it.thumb); } };
  img.dataset.p = "";
  img.referrerPolicy = "no-referrer";
  img.src = it.full || it.thumb;
  lb.hidden = false;
}
$("#lightbox").onclick = () => { $("#lightbox").hidden = true; $("#lightbox img").src = ""; };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("#lightbox").hidden = true;
  if (e.key === "a" && (e.ctrlKey || e.metaKey) && state.items.length && !/INPUT|SELECT/.test(document.activeElement.tagName)) {
    e.preventDefault(); state.items.forEach((i) => state.selected.add(i.id)); refreshSel();
  }
});

// ── downloading ─────────────────────────────────────────────────────────────
$("#dl-btn").onclick = async () => {
  const sel = state.items.filter((i) => state.selected.has(i.id));
  const pending = sel.filter((i) => !i.full);
  try {
    if (pending.length) { await resolveItems(pending); render(); }
    const chosen = sel.filter((i) => i.full);
    if (!chosen.length) return setStatus("Nothing to download.", true);
    if (mode() === "zip") return zipDownload(chosen);
    if (mode() === "files") return filesDownload(chosen);
    const { job } = await api("/api/download", { method: "POST",
      body: JSON.stringify({ urls: chosen.map((i) => i.full), folder: $("#folder").value, referer: state.scan.url }) });
    state.job = job;
    updateCount();
    $("#progress").hidden = false;
    poll();
  } catch (e) { setStatus(e.message, true); }
};
async function filesDownload(items) {
  $("#dl-btn").disabled = true;
  for (const [k, it] of items.entries()) {
    const a = document.createElement("a");
    a.href = proxied(it.full) + `&dl=1&i=${k + 1}&n=${items.length}`;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setStatus(`Sent ${k + 1} of ${items.length} files to Firefox's downloads…`);
    await new Promise((r) => setTimeout(r, 250));
  }
  $("#dl-btn").disabled = false;
  setStatus(`Sent ${items.length} files to Firefox's downloads. Check its downloads panel for progress and any failures.`);
}

function zipDownload(items) {
  const f = $("#zip-form");
  f.elements.payload.value = JSON.stringify({ urls: items.map((i) => i.full), referer: state.scan.url,
    name: $("#zipname").value.trim() || state.scan.title || "gallery" });
  f.submit();
  setStatus(`Sending ${items.length} images as a ZIP: choose where to save it, and watch progress in Firefox's downloads panel. `
    + "Anything that fails to download is listed in _failed.txt inside the ZIP.");
}

$("#cancel-btn").onclick = () => state.job && api(`/api/jobs/${state.job}/cancel`, { method: "POST" });

async function poll() {
  let j;
  try { j = await api(`/api/jobs/${state.job}`); } catch (e) { setStatus(e.message, true); return; }
  const c = j.counts, finished = (c.done || 0) + (c.skipped || 0) + (c.error || 0) + (c.cancelled || 0);
  $("#prog-fill").style.width = (100 * finished / j.total) + "%";
  $("#prog-text").textContent = `${c.done || 0} saved · ${c.skipped || 0} skipped · ${c.error || 0} failed of ${j.total} · ${fmtBytes(j.bytes)}`;
  const byUrl = new Map(j.files.map((f) => [f.url, f]));
  document.querySelectorAll(".tile").forEach((t) => {
    const it = state.items[+t.dataset.id], f = it && byUrl.get(it.full);
    t.className = t.className.replace(/\bst-\S+/g, "").trim();
    if (f) { t.classList.add("st-" + f.status); if (f.error) t.title = `${it.full}\n${f.error}`; }
  });
  if (j.state === "running") return setTimeout(poll, 700);
  state.job = null;
  updateCount();
  $("#cancel-btn").hidden = true;
  const errs = j.files.filter((f) => f.status === "error");
  setStatus(`${j.state === "cancelled" ? "Cancelled" : "Finished"}: ${c.done || 0} saved, ${c.skipped || 0} skipped, ${errs.length} failed → ${state.settings.download_root}/${j.folder}`
    + (errs.length ? `. First error: ${errs[0].error}` : ""), errs.length > 0);
  setTimeout(() => { $("#cancel-btn").hidden = false; }, 0);
}

// ── folder browser ──────────────────────────────────────────────────────────
let browsePath = "";
$("#browse-btn").onclick = () => { browseTo(parentOf($("#folder").value)); $("#folder-dlg").showModal(); };
$("#folder-cancel").onclick = () => $("#folder-dlg").close();
$("#folder-pick").onclick = () => {
  const extra = $("#new-folder").value.trim();
  $("#folder").value = [browsePath, extra].filter(Boolean).join("/");
  $("#new-folder").value = "";
  $("#folder-dlg").close();
};
const parentOf = (p) => p.split("/").filter(Boolean).slice(0, -1).join("/");

async function browseTo(path) {
  let res;
  try { res = await api("/api/folders?path=" + encodeURIComponent(path)); } catch { res = { path: "", folders: [] }; }
  if (!res.exists && path) return browseTo(parentOf(path));
  browsePath = res.path;
  const crumbs = $("#crumbs");
  crumbs.innerHTML = "";
  const parts = browsePath ? browsePath.split("/") : [];
  const mk = (label, p) => { const a = document.createElement("a"); a.textContent = label; a.onclick = () => browseTo(p); return a; };
  crumbs.appendChild(mk(state.settings.download_root, ""));
  parts.forEach((p, i) => { crumbs.append(" / "); crumbs.appendChild(mk(p, parts.slice(0, i + 1).join("/"))); });
  const ul = $("#folder-list");
  ul.innerHTML = "";
  if (browsePath) { const li = document.createElement("li"); li.textContent = "⬑ .."; li.onclick = () => browseTo(parentOf(browsePath)); ul.appendChild(li); }
  for (const d of res.folders) {
    const li = document.createElement("li");
    li.textContent = "📁 " + d;
    li.onclick = () => browseTo([browsePath, d].filter(Boolean).join("/"));
    ul.appendChild(li);
  }
  if (!res.folders.length) { const li = document.createElement("li"); li.className = "none"; li.textContent = "(no subfolders)"; ul.appendChild(li); }
}

// ── boot ────────────────────────────────────────────────────────────────────
(async () => {
  api("/api/extension").then((e) => { $("#ext-ver").textContent = `v${e.version}${e.signed ? "" : ", unsigned"}`; }).catch(() => {});
  $("#bookmarklet").href = `javascript:location.href='${location.origin}/?url='+encodeURIComponent(location.href)`;
  try { await loadSettings(); } catch (e) { setStatus("Could not load settings: " + e.message, true); }
  const u = new URLSearchParams(location.search).get("url");
  if (u) { $("#url").value = u; scan(u); }
})();
