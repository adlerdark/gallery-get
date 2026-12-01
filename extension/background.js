"use strict";
/* global getSettings */

// ── open the picker for a tab ───────────────────────────────────────────────
async function openPicker(tab) {
  if (!tab || !/^https?:/.test(tab.url || "")) return;
  await browser.windows.create({
    url: browser.runtime.getURL(`picker.html?tab=${tab.id}`),
    type: "popup", width: 1180, height: 860,
  });
}
browser.browserAction.onClicked.addListener(openPicker);

browser.contextMenus.create({ id: "gg-page", title: "gallery-get: pick images on this page", contexts: ["page", "image", "link"] });
browser.contextMenus.onClicked.addListener((info, tab) => { if (info.menuItemId === "gg-page") openPicker(tab); });

// ── Referer for downloads (many image hosts refuse hotlinked requests) ─────
const refererFor = new Map(); // image url -> gallery page url
browser.webRequest.onBeforeSendHeaders.addListener((d) => {
  const ref = refererFor.get(d.url);
  if (!ref) return {};
  const headers = d.requestHeaders.filter((h) => h.name.toLowerCase() !== "referer");
  headers.push({ name: "Referer", value: ref });
  return { requestHeaders: headers };
}, { urls: ["<all_urls>"] }, ["blocking", "requestHeaders"]);

// ── download queue ──────────────────────────────────────────────────────────
// A job is a list of files; at most `concurrency` downloads run at once across all jobs.
const queue = [];          // {job, idx}
const jobs = new Map();    // jobId -> {files: [{url, filename, status, error}], referer, settings}
const active = new Map();  // downloadId -> {job, idx}
let starting = 0;          // downloads.download() calls in flight

function notify(jobId) {
  const job = jobs.get(jobId);
  browser.runtime.sendMessage({ type: "job", id: jobId, files: job.files }).catch(() => {});
  const left = queue.length + active.size;
  browser.browserAction.setBadgeText({ text: left ? String(left) : "" });
  browser.browserAction.setBadgeBackgroundColor({ color: "#e0457b" });
}

async function startOne(entry) {
  const job = jobs.get(entry.job), f = job.files[entry.idx];
  f.status = "downloading";
  refererFor.set(f.url, job.referer);
  const opts = { url: f.url, filename: f.filename, conflictAction: job.settings.conflict, saveAs: false };
  try {
    let id;
    try {
      id = await browser.downloads.download({ ...opts, headers: [{ name: "Referer", value: job.referer }] });
    } catch {
      id = await browser.downloads.download(opts); // Referer not allowed here: webRequest adds it instead
    }
    active.set(id, entry);
  } catch (e) {
    f.status = "error";
    f.error = String(e.message || e);
    refererFor.delete(f.url);
    pump();
  }
  notify(entry.job);
}

async function pump() {
  const conc = (await getSettings()).concurrency;
  while (queue.length && active.size + starting < conc) {
    starting++;
    const entry = queue.shift();
    startOne(entry).finally(() => { starting--; });
  }
}
browser.downloads.onChanged.addListener(async (delta) => {
  const entry = active.get(delta.id);
  if (!entry || !delta.state) return;
  const st = delta.state.current;
  if (st !== "complete" && st !== "interrupted") return;
  active.delete(delta.id);
  const job = jobs.get(entry.job), f = job.files[entry.idx];
  refererFor.delete(f.url);
  if (st === "complete") {
    f.status = "done";
    if (job.settings.erase_finished) browser.downloads.erase({ id: delta.id }).catch(() => {});
  } else {
    f.status = "error";
    f.error = delta.error?.current || "interrupted";
  }
  notify(entry.job);
  pump();
});

browser.runtime.onMessage.addListener(async (msg) => {
  if (msg.type === "download") {
    const settings = await getSettings();
    const id = Math.random().toString(36).slice(2, 10);
    jobs.set(id, { referer: msg.referer, settings,
      files: msg.files.map((f) => ({ url: f.url, filename: f.filename, status: "queued" })) });
    msg.files.forEach((_, idx) => queue.push({ job: id, idx }));
    notify(id);
    pump();
    return { id };
  }
  if (msg.type === "cancel") {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].job === msg.id) {
        jobs.get(msg.id).files[queue[i].idx].status = "cancelled";
        queue.splice(i, 1);
      }
    }
    for (const [dlId, entry] of active) {
      if (entry.job === msg.id) browser.downloads.cancel(dlId).catch(() => {});
    }
    notify(msg.id);
    return { ok: true };
  }
  if (msg.type === "referer") {
    for (const u of msg.urls) refererFor.set(u, msg.referer);
    return { ok: true };
  }
  if (msg.type === "job") return jobs.get(msg.id) || null;
  return undefined;
});
