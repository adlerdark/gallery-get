"use strict";
// Shared by background.js and picker.js.

const DEFAULTS = {
  save_mode: "files",                            // files (Downloads subfolder) | zip (one ZIP, Save As dialog)
  zip_template: "{title}",                       // ZIP file name
  zip_subfolder: true,                           // put the images in a folder inside the ZIP
  folder_template: "gallery-get/{site}/{title}", // relative to Firefox's Downloads folder
  filename_mode: "original",                     // original | numbered | numbered_original
  conflict: "uniquify",                          // uniquify | overwrite
  concurrency: 4,
  select_groups: ["direct"],
  erase_finished: false,                         // remove finished items from Firefox's downloads list
  server_url: "",                                // optional: gallery-get web UI, for "Open in web UI"
};

async function getSettings() {
  const s = await browser.storage.local.get("settings");
  return { ...DEFAULTS, ...(s.settings || {}) };
}

const IMG_EXT_RE = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|heic)$/i;

// Firefox rejects path segments with these characters, leading/trailing dots or spaces.
function safeName(s, max = 120) {
  try { s = decodeURIComponent(s || ""); } catch { s = s || ""; }
  s = s.replace(/[<>:"/\\|?*\x00-\x1f~]+/g, " ").replace(/\s+/g, " ").trim().replace(/^[.\s]+|[.\s]+$/g, "");
  s = s.slice(0, max).replace(/[.\s]+$/, "");
  return s || "untitled";
}

function renderFolder(tpl, site, title) {
  // Drop a trailing " - SiteName" from page titles
  const t = (title || "").replace(/\s+[|–—-]\s+(?!.*\s[|–—-]\s).*$/, "").trim() || title;
  const d = new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return (tpl || "{site}/{title}")
    .replaceAll("{site}", safeName(site || "site"))
    .replaceAll("{title}", safeName(t || "gallery"))
    .replaceAll("{date}", date)
    .split(/[\\/]+/).filter((p) => p.trim() && p !== "." && p !== "..").map((p) => safeName(p)).join("/");
}

function cleanFolder(f) {
  return (f || "").split(/[\\/]+/).filter((p) => p.trim() && p.trim() !== "." && p.trim() !== "..")
    .map((p) => safeName(p)).join("/");
}

const CT_EXT = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
  "image/avif": ".avif", "image/bmp": ".bmp", "image/heic": ".heic" };

function targetName(url, idx, total, mode, ctype) {
  let base;
  try { base = safeName(new URL(url).pathname.split("/").pop()) || "image"; } catch { base = "image"; }
  let dot = base.lastIndexOf("."), stem = dot > 0 ? base.slice(0, dot) : base, ext = dot > 0 ? base.slice(dot) : "";
  if (!IMG_EXT_RE.test(ext)) { stem = base; ext = CT_EXT[(ctype || "").split(";")[0].trim()] || ".jpg"; }
  const n = String(idx).padStart(Math.max(3, String(total).length), "0");
  if (mode === "numbered") return n + ext;
  if (mode === "numbered_original") return `${n}_${stem}${ext}`;
  return stem + ext;
}
