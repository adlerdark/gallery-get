// Injected into the gallery tab. Reads the live (already rendered) DOM, so JavaScript-built and
// logged-in galleries work. The value of the last expression is returned to the picker.
// Same grouping as the web app's scraper.py: direct / linked / inline.
(() => {
  const IMG_EXT = /\.(jpe?g|jfif|png|gif|webp|avif|bmp|heic)$/i;
  const LAZY = ["data-src", "data-original", "data-lazy-src", "data-lazy", "data-url", "data-full",
    "data-img", "data-echo", "data-hi-res"];
  const JUNK = /(logo|avatar|icon|sprite|banner|spacer|blank|pixel|1px|loader|placeholder|emoji|badge|button|flag|captcha|\/ads?\/|advert)/i;

  const abs = (u) => {
    if (!u) return null;
    u = u.trim();
    if (/^(data:|javascript:|#|about:|blob:)/i.test(u)) return null;
    try {
      const x = new URL(u, document.baseURI);
      return /^https?:$/.test(x.protocol) ? x.href : null;
    } catch { return null; }
  };
  const isImg = (u) => { try { return IMG_EXT.test(new URL(u).pathname); } catch { return false; } };
  const isSvg = (u) => /\.svg($|\?)/i.test(u || "");

  const srcsetPick = (ss, largest) => {
    let best = null, bestW = largest ? -1 : Infinity;
    for (const part of ss.split(",")) {
      const [url, d] = part.trim().split(/\s+/);
      if (!url) continue;
      const w = d ? parseFloat(d) || 0 : 0;
      if (largest ? w > bestW : w < bestW) { best = url; bestW = w; }
    }
    return abs(best);
  };
  const thumbOf = (img) => {
    for (const a of LAZY) { const u = abs(img.getAttribute(a)); if (u) return u; }
    const cur = abs(img.currentSrc);
    if (cur && !JUNK.test(cur)) return cur;
    for (const a of ["data-srcset", "srcset"]) {
      const ss = img.getAttribute(a);
      if (ss) { const u = srcsetPick(ss, false); if (u) return u; }
    }
    return abs(img.getAttribute("src"));
  };
  const largestOf = (img) => {
    for (const a of ["data-srcset", "srcset"]) {
      const ss = img.getAttribute(a);
      if (ss) { const u = srcsetPick(ss, true); if (u) return u; }
    }
    return thumbOf(img);
  };
  const tooSmall = (img) => {
    const w = parseInt(img.getAttribute("width"), 10), h = parseInt(img.getAttribute("height"), 10);
    if ((w && w < 60) || (h && h < 60)) return true;
    const lazy = LAZY.some((a) => img.hasAttribute(a));
    return !lazy && img.complete && img.naturalWidth > 0 && img.naturalWidth < 60 && img.naturalHeight < 60;
  };

  const here = location.href.split("#")[0].replace(/\/$/, "");
  const items = [], seen = new Set(), linkedImgs = new Set();
  const add = (group, thumb, full, page, size) => {
    const key = full || page;
    if (!key || seen.has(key)) return;
    seen.add(key);
    items.push({ id: items.length, group, thumb: thumb || full, full, page, size });
  };

  for (const a of document.querySelectorAll("a[href]")) {
    const img = a.querySelector("img");
    if (!img) continue;
    linkedImgs.add(img);
    if (tooSmall(img)) continue;
    const thumb = thumbOf(img), href = abs(a.getAttribute("href"));
    if (!thumb || !href || isSvg(thumb)) continue;
    let size = a.getAttribute("data-size");
    if (!size && a.dataset.pswpWidth && a.dataset.pswpHeight) size = `${a.dataset.pswpWidth}x${a.dataset.pswpHeight}`;
    if (isImg(href)) add("direct", thumb, href, null, size);
    else if (href.split("#")[0].replace(/\/$/, "") !== here) add("linked", thumb, null, href, null);
  }
  for (const img of document.querySelectorAll("img")) {
    if (linkedImgs.has(img) || tooSmall(img)) continue;
    const full = largestOf(img);
    if (!full || JUNK.test(full) || isSvg(full)) continue;
    add("inline", thumbOf(img), full, null, null);
  }

  const meta = (sel) => document.querySelector(sel)?.getAttribute("content")?.trim();
  const title = meta('meta[property="og:title"]') || meta('meta[name="twitter:title"]') || document.title.trim()
    || document.querySelector("h1")?.textContent.trim() || "";
  return { url: location.href, title, site: location.hostname.replace(/^www\./, ""), items };
})();
