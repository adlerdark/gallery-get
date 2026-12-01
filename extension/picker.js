"use strict";
/* global getSettings, renderFolder, cleanFolder, targetName, safeName, ZipWriter */
const $ = (s, el = document) => el.querySelector(s);
const GROUPS = {
  direct: { title: "Linked full-size images", hint: "Thumbnails that link straight to an image file — these are the gallery photos." },
  linked: { title: "Linked pages", hint: "Thumbnails that link to another page: an image-host viewer page (resolve to find the full image) or a related gallery (usually leave these unselected)." },
  inline: { title: "Other images on the page", hint: "Images not wrapped in a link, at the largest size the page offers." },
};
const tabId = +new URLSearchParams(location.search).get("tab");
const state = { scan: null, items: [], selected: new Set(), last: null, order: [], settings: null, job: null };

const fileName = (u) => { try { return decodeURIComponent(new URL(u).pathname.split("/").pop()) || u; } catch { return u; } };
const setStatus = (msg, err = false) => { const s = $("#status"); s.textContent = msg || ""; s.className = "status" + (err ? " err" : ""); };

// ── scanning ────────────────────────────────────────────────────────────────
async function scan(keepSelection = false) {
  setStatus("Scanning the page…");
  let res;
  try {
    [res] = await browser.tabs.executeScript(tabId, { file: "/scan.js", allFrames: false });
  } catch (e) {
    $("#page-title").textContent = "Can't scan this tab";
    return setStatus(`Firefox wouldn't let the extension read this tab (${e.message}). `
      + "Built-in pages and addons.mozilla.org can't be scanned.", true);
  }
  const prevSel = new Set(state.items.filter((i) => state.selected.has(i.id)).map((i) => i.full || i.page));
  state.scan = res;
  state.items = res.items;
  state.selected = new Set(res.items.filter((i) => keepSelection && prevSel.size
    ? prevSel.has(i.full || i.page) || state.settings.select_groups.includes(i.group)
    : state.settings.select_groups.includes(i.group)).map((i) => i.id));
  state.last = null;
  if (!keepSelection || !$("#folder").value) $("#folder").value = renderFolder(state.settings.folder_template, res.site, res.title);
  if (!keepSelection || !$("#zipname").value) $("#zipname").value = zipDefault();
  document.title = `gallery-get · ${res.title || res.site}`;
  // Let the background send the gallery as Referer for thumbnails and page lookups
  browser.runtime.sendMessage({ type: "referer", referer: res.url,
    urls: res.items.flatMap((i) => [i.thumb, i.page].filter(Boolean)) }).catch(() => {});
  render();
  const n = (g) => res.items.filter((i) => i.group === g).length;
  setStatus(res.items.length ? `Found ${n("direct")} linked full-size, ${n("linked")} linked pages, ${n("inline")} other images.`
    : "No images found yet. If the gallery loads as you scroll, scroll down in the tab and press Rescan.");
}

const zipDefault = () => safeName(renderFolder(state.settings.zip_template || "{title}", state.scan.site, state.scan.title)
  .replaceAll("/", " - "));
const mode = () => $("#mode").value;
function applyMode() {
  $("#files-box").hidden = mode() !== "files";
  $("#zip-box").hidden = mode() !== "zip";
}
$("#mode").onchange = applyMode;

// ── rendering ───────────────────────────────────────────────────────────────
function render() {
  $("#page-title").textContent = state.scan.title || "(untitled)";
  $("#page-site").textContent = state.scan.site;
  const wrap = $("#groups");
  wrap.textContent = "";
  state.order = [];
  for (const [g, meta] of Object.entries(GROUPS)) {
    const items = state.items.filter((i) => i.group === g);
    if (!items.length) continue;
    const sec = document.createElement("section");
    sec.className = "group";
    const head = document.createElement("div");
    head.className = "group-head";
    const h2 = document.createElement("h2");
    h2.textContent = `${meta.title} `;
    const cnt = document.createElement("span");
    cnt.className = "muted";
    cnt.textContent = `(${items.length})`;
    h2.appendChild(cnt);
    head.appendChild(h2);
    const actions = [["all", "All"], ["none", "None"], ["invert", "Invert"]];
    if (g === "linked") actions.push(["resolve", "Resolve full-size"]);
    for (const [a, label] of actions) {
      const b = document.createElement("button");
      b.className = a === "resolve" ? "small" : "ghost small";
      b.textContent = label;
      b.onclick = () => groupAction(g, a, b);
      head.appendChild(b);
    }
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = meta.hint;
    head.appendChild(hint);
    const grid = document.createElement("div");
    grid.className = "grid";
    for (const it of items) { state.order.push(it.id); grid.appendChild(tile(it)); }
    sec.append(head, grid);
    wrap.appendChild(sec);
  }
  updateCount();
}

function tile(it) {
  const t = document.createElement("div");
  t.className = "tile" + (state.selected.has(it.id) ? " sel" : "") + (it.full ? "" : " unresolved");
  t.dataset.id = it.id;
  const img = document.createElement("img");
  img.loading = "lazy";
  img.alt = "";
  img.src = it.thumb;
  const mk = (cls, text) => { const s = document.createElement("span"); s.className = cls; if (text) s.textContent = text; return s; };
  const zoom = mk("zoom", "⤢");
  zoom.title = "Preview full-size";
  t.append(img, mk("check"), zoom,
    mk("meta", it.full ? fileName(it.full) + (it.size ? ` · ${it.size}` : "") : "page: " + fileName(it.page)), mk("badge"));
  t.title = it.full || it.page;
  t.onclick = (e) => (e.target === zoom ? preview(it) : toggle(it.id, e.shiftKey));
  return t;
}

function toggle(id, range) {
  if (range && state.last !== null) {
    const a = state.order.indexOf(state.last), b = state.order.indexOf(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    const on = state.selected.has(state.last);
    for (const x of state.order.slice(lo, hi + 1)) on ? state.selected.add(x) : state.selected.delete(x);
  } else if (state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  state.last = id;
  refreshSel();
}
function refreshSel() {
  document.querySelectorAll(".tile").forEach((t) => t.classList.toggle("sel", state.selected.has(+t.dataset.id)));
  updateCount();
}
function updateCount() {
  $("#sel-count").textContent = `${state.selected.size} selected`;
  $("#dl-btn").disabled = !state.selected.size;
}

async function groupAction(g, action, btn) {
  const ids = state.items.filter((i) => i.group === g).map((i) => i.id);
  if (action === "all") ids.forEach((i) => state.selected.add(i));
  if (action === "none") ids.forEach((i) => state.selected.delete(i));
  if (action === "invert") ids.forEach((i) => (state.selected.has(i) ? state.selected.delete(i) : state.selected.add(i)));
  if (action === "resolve") {
    btn.disabled = true;
    await resolveItems(state.items.filter((i) => i.group === g && !i.full));
    btn.disabled = false;
    return render();
  }
  refreshSel();
}

// ── resolving image-host pages (port of scraper.resolve_page) ───────────────
const JUNK = /(logo|avatar|icon|sprite|banner|spacer|blank|pixel|1px|loader|placeholder|emoji|badge|button|flag|captcha|\/ads?\/|advert)/i;
const IMG_EXT = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|heic)$/i;

async function resolvePage(pageUrl) {
  const r = await fetch(pageUrl, { credentials: "include" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  if ((r.headers.get("content-type") || "").startsWith("image/")) return r.url;
  const doc = new DOMParser().parseFromString(await r.text(), "text/html");
  const base = r.url;
  const abs = (u) => { try { const x = new URL(u, base); return /^https?:$/.test(x.protocol) ? x.href : null; } catch { return null; } };
  const isImg = (u) => { try { return IMG_EXT.test(new URL(u).pathname); } catch { return false; } };
  const cands = new Map();
  const bump = (u, s) => { if (u && !JUNK.test(u) && !/\.svg($|\?)/i.test(u)) cands.set(u, (cands.get(u) || 0) + s); };
  for (const m of doc.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"], link[rel="image_src"]')) {
    bump(abs(m.getAttribute("content") || m.getAttribute("href")), 3);
  }
  for (const a of doc.querySelectorAll("a[href]")) {
    const h = abs(a.getAttribute("href"));
    if (h && isImg(h)) bump(h, a.querySelector("img") ? 4 : 2);
  }
  for (const img of doc.querySelectorAll("img")) {
    const w = parseInt(img.getAttribute("width"), 10), h = parseInt(img.getAttribute("height"), 10);
    if ((w && w < 60) || (h && h < 60)) continue;
    const u = abs(img.getAttribute("data-src") || img.getAttribute("data-original") || img.getAttribute("src"));
    let s = 1;
    const ident = `${img.id} ${img.className} ${img.alt}`.toLowerCase();
    if (/(main|full|big|large|original|image-viewer|show_image|img_?view|picture)/.test(ident)) s += 4;
    if (u && /(\/full\/|\/big\/|\/large\/|\/orig|\/images?\/)/.test(u)) s += 1;
    if (w && h) s += Math.min((w * h) / 200000, 3);
    bump(u, s);
  }
  let best = null, bestS = -1;
  for (const [u, s] of cands) if (s > bestS) { best = u; bestS = s; }
  return best;
}

async function resolveItems(items) {
  if (!items.length) return;
  setStatus(`Resolving ${items.length} linked pages…`);
  let ok = 0, next = 0;
  const worker = async () => {
    while (next < items.length) {
      const it = items[next++];
      try { const f = await resolvePage(it.page); if (f) { it.full = f; ok++; } } catch { /* left unresolved */ }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  setStatus(`Resolved ${ok} of ${items.length} linked pages.` + (ok < items.length ? " Unresolved ones are skipped when downloading." : ""));
}

function preview(it) {
  const lb = $("#lightbox");
  $("img", lb).src = it.full || it.thumb;
  lb.hidden = false;
}
$("#lightbox").onclick = () => { $("#lightbox").hidden = true; $("#lightbox img").removeAttribute("src"); };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("#lightbox").hidden = true;
  if (e.key === "a" && (e.ctrlKey || e.metaKey) && !/INPUT|SELECT/.test(document.activeElement.tagName)) {
    e.preventDefault(); state.items.forEach((i) => state.selected.add(i.id)); refreshSel();
  }
});

// ── downloading (handed to the background, which drives Firefox's downloader) ──
$("#dl-btn").onclick = async () => {
  const sel = state.items.filter((i) => state.selected.has(i.id));
  const pending = sel.filter((i) => !i.full);
  if (pending.length) { await resolveItems(pending); render(); }
  const chosen = sel.filter((i) => i.full);
  if (!chosen.length) return setStatus("Nothing to download.", true);
  if (mode() === "zip") return zipDownload(chosen);
  state.zipAbort = null;
  const folder = cleanFolder($("#folder").value);
  const used = new Set();
  const files = chosen.map((it, k) => {
    let name = targetName(it.full, k + 1, chosen.length, state.settings.filename_mode);
    const dot = name.lastIndexOf("."), stem = name.slice(0, dot), ext = name.slice(dot);
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`;
    used.add(name.toLowerCase());
    return { url: it.full, filename: folder ? `${folder}/${name}` : name };
  });
  const { id } = await browser.runtime.sendMessage({ type: "download", files, referer: state.scan.url });
  state.job = id;
  $("#progress").hidden = false;
  $("#cancel-btn").hidden = false;
  setStatus(`Downloading ${files.length} images to Downloads/${folder}`);
};
$("#cancel-btn").onclick = () => {
  if (state.zipAbort) state.zipAbort.abort();
  else if (state.job) browser.runtime.sendMessage({ type: "cancel", id: state.job });
};

// ── ZIP: fetch here, build in memory, hand to Firefox with a Save As dialog ──
const fmtBytes = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`);

function markTile(url, status, error) {
  const it = state.items.find((i) => i.full === url);
  const t = it && document.querySelector(`.tile[data-id="${it.id}"]`);
  if (!t) return;
  t.className = t.className.replace(/\bst-\S+/g, "").trim();
  t.classList.add(`st-${status}`);
  if (error) t.title = `${url}\n${error}`;
}

async function zipDownload(items) {
  const abort = new AbortController();
  state.zipAbort = abort;
  state.job = null;
  $("#dl-btn").disabled = true;
  $("#progress").hidden = false;
  $("#cancel-btn").hidden = false;
  $("#prog-fill").style.width = "0%";
  const name = safeName($("#zipname").value || zipDefault());
  const prefix = state.settings.zip_subfolder ? `${name}/` : "";
  // The background adds the gallery as Referer to these requests
  await browser.runtime.sendMessage({ type: "referer", referer: state.scan.url, urls: items.map((i) => i.full) });

  const results = new Array(items.length);
  let next = 0, finished = 0, bytes = 0, failed = 0;
  const progress = () => {
    $("#prog-fill").style.width = `${(100 * finished) / items.length}%`;
    $("#prog-text").textContent = `Fetched ${finished - failed} · ${failed} failed of ${items.length} · ${fmtBytes(bytes)}`;
  };
  const worker = async () => {
    while (next < items.length && !abort.signal.aborted) {
      const k = next++, url = items[k].full;
      markTile(url, "downloading");
      try {
        const r = await fetch(url, { credentials: "include", signal: abort.signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const ctype = r.headers.get("content-type") || "";
        if (ctype.startsWith("text/html")) throw new Error("got an HTML page instead of an image (hotlink protection?)");
        const data = new Uint8Array(await r.arrayBuffer());
        results[k] = { data, ctype };
        bytes += data.length;
        markTile(url, "done");
      } catch (e) {
        if (abort.signal.aborted) break;
        results[k] = { error: String(e.message || e) };
        failed++;
        markTile(url, "error", results[k].error);
      }
      finished++;
      progress();
    }
  };
  try {
    await Promise.all(Array.from({ length: state.settings.concurrency }, worker));
    if (abort.signal.aborted) {
      setStatus("Cancelled. No ZIP was saved.");
      return;
    }
    const zip = new ZipWriter(), used = new Set(), errors = [];
    results.forEach((res, k) => {
      if (res.error) { errors.push(`${items[k].full}\t${res.error}`); return; }
      let fname = targetName(items[k].full, k + 1, items.length, state.settings.filename_mode, res.ctype);
      const dot = fname.lastIndexOf("."), stem = fname.slice(0, dot), ext = fname.slice(dot);
      for (let n = 2; used.has(fname.toLowerCase()); n++) fname = `${stem} (${n})${ext}`;
      used.add(fname.toLowerCase());
      zip.add(prefix + fname, res.data);
    });
    if (errors.length) zip.add(`${prefix}_failed.txt`, new TextEncoder().encode(`Could not download:\n${errors.join("\n")}\n`));
    if (errors.length === items.length) {
      setStatus(`All ${items.length} images failed, so no ZIP was made. First error: ${results[0].error}`, true);
      return;
    }
    const blobUrl = URL.createObjectURL(zip.blob());
    setStatus("Choose where to save the ZIP…");
    let dlId;
    try {
      dlId = await browser.downloads.download({ url: blobUrl, filename: `${name}.zip`, saveAs: true });
    } catch (e) {
      URL.revokeObjectURL(blobUrl);
      // Closing the Save As dialog rejects with "Download canceled by the user"
      setStatus(/cancel/i.test(e.message) ? "Save cancelled. Press Download to try again." : `Couldn't save the ZIP: ${e.message}`, !/cancel/i.test(e.message));
      return;
    }
    const done = (d) => {
      if (d.id !== dlId || !d.state || d.state.current === "in_progress") return;
      browser.downloads.onChanged.removeListener(done);
      URL.revokeObjectURL(blobUrl);
    };
    browser.downloads.onChanged.addListener(done);
    setStatus(`Saved ${items.length - errors.length} images as ${name}.zip (${fmtBytes(zip.size)})`
      + (errors.length ? `. ${errors.length} failed and are listed in _failed.txt inside the ZIP.` : "."), errors.length > 0);
  } catch (e) {
    setStatus(`ZIP failed: ${e.message}`, true);
  } finally {
    state.zipAbort = null;
    $("#cancel-btn").hidden = true;
    updateCount();
  }
}

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type !== "job" || msg.id !== state.job) return;
  const c = {};
  for (const f of msg.files) c[f.status] = (c[f.status] || 0) + 1;
  const total = msg.files.length, finished = (c.done || 0) + (c.error || 0) + (c.cancelled || 0);
  $("#prog-fill").style.width = `${(100 * finished) / total}%`;
  $("#prog-text").textContent = `${c.done || 0} saved · ${c.error || 0} failed · ${c.cancelled || 0} cancelled of ${total}`;
  const byUrl = new Map(msg.files.map((f) => [f.url, f]));
  document.querySelectorAll(".tile").forEach((t) => {
    const it = state.items[+t.dataset.id], f = it && byUrl.get(it.full);
    t.className = t.className.replace(/\bst-\S+/g, "").trim();
    if (f) { t.classList.add(`st-${f.status}`); if (f.error) t.title = `${it.full}\n${f.error}`; }
  });
  if (finished === total) {
    $("#cancel-btn").hidden = true;
    const errs = msg.files.filter((f) => f.status === "error");
    setStatus(`Finished: ${c.done || 0} saved, ${errs.length} failed.` + (errs.length ? ` First error: ${errs[0].error}` : ""), errs.length > 0);
  }
});

// ── settings ────────────────────────────────────────────────────────────────
const FIELDS = ["save_mode", "zip_template", "folder_template", "filename_mode", "conflict", "concurrency"];
$("#settings-btn").onclick = () => {
  const f = $("#settings-form"), s = state.settings;
  for (const k of FIELDS) f.elements[k].value = s[k];
  for (const g of Object.keys(GROUPS)) f.elements[`sg_${g}`].checked = s.select_groups.includes(g);
  f.elements.erase_finished.checked = !!s.erase_finished;
  f.elements.zip_subfolder.checked = !!s.zip_subfolder;
  $("#settings-dlg").showModal();
};
$("#settings-dlg").addEventListener("close", async () => {
  if ($("#settings-dlg").returnValue !== "save") return;
  const f = $("#settings-form"), s = { ...state.settings };
  for (const k of FIELDS) s[k] = f.elements[k].value;
  s.concurrency = Math.max(1, Math.min(16, parseInt(s.concurrency, 10) || 4));
  s.select_groups = Object.keys(GROUPS).filter((g) => f.elements[`sg_${g}`].checked);
  s.erase_finished = f.elements.erase_finished.checked;
  s.zip_subfolder = f.elements.zip_subfolder.checked;
  await browser.storage.local.set({ settings: s });
  const oldDefault = state.scan && renderFolder(state.settings.folder_template, state.scan.site, state.scan.title);
  const oldZip = state.scan && zipDefault();
  state.settings = s;
  if (state.scan && $("#folder").value === oldDefault) $("#folder").value = renderFolder(s.folder_template, state.scan.site, state.scan.title);
  if (state.scan && $("#zipname").value === oldZip) $("#zipname").value = zipDefault();
  $("#mode").value = s.save_mode;
  applyMode();
  setStatus("Settings saved.");
});

$("#rescan-btn").onclick = () => scan(true);

(async () => {
  state.settings = await getSettings();
  $("#mode").value = state.settings.save_mode;
  applyMode();
  scan();
})();
