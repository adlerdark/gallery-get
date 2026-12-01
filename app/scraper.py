"""Gallery page scanning: find thumbnails and the full-size images they link to."""

import re
import threading
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urljoin, urlparse

import requests
from bs4 import BeautifulSoup

try:  # Browser-impersonating client, used only when a site blocks plain requests
    from curl_cffi import requests as cffi_requests
except Exception:  # pragma: no cover
    cffi_requests = None

DEFAULT_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0"
IMG_EXT_RE = re.compile(r"\.(jpe?g|jfif|png|gif|webp|avif|bmp|heic)$", re.I)
LAZY_ATTRS = ("data-src", "data-original", "data-lazy-src", "data-lazy", "data-url",
              "data-full", "data-img", "data-echo", "data-hi-res", "src")
JUNK_RE = re.compile(r"(logo|avatar|icon|sprite|banner|spacer|blank|pixel|1px|loader|placeholder|"
                     r"emoji|badge|button|flag|captcha|/ads?/|advert)", re.I)

_local = threading.local()


def _session(ua):
    s = getattr(_local, "session", None)
    if s is None:
        s = requests.Session()
        _local.session = s
    s.headers.update({
        "User-Agent": ua or DEFAULT_UA,
        "Accept-Language": "en-US,en;q=0.9",
    })
    return s


def fetch(url, referer=None, ua=None, stream=False, timeout=30, accept=None):
    """GET with browser-ish headers; falls back to curl_cffi impersonation on 403/503."""
    headers = {"Accept": accept or "text/html,application/xhtml+xml,image/avif,image/webp,*/*;q=0.8"}
    if referer:
        headers["Referer"] = referer
    r = _session(ua).get(url, headers=headers, stream=stream, timeout=timeout, allow_redirects=True)
    if r.status_code in (403, 429, 503) and cffi_requests is not None:
        r.close()
        r = cffi_requests.get(url, headers=headers, impersonate="firefox", stream=stream,
                              timeout=timeout, allow_redirects=True)
    return r


def is_image_url(url):
    try:
        return bool(IMG_EXT_RE.search(urlparse(url).path))
    except Exception:
        return False


def _clean(url, base):
    if not url:
        return None
    url = url.strip()
    if url.startswith(("data:", "javascript:", "#", "about:", "blob:")):
        return None
    full = urljoin(base, url)
    return full if full.startswith(("http://", "https://")) else None


def _srcset_best(srcset, base, largest=True):
    best, best_w = None, -1 if largest else 10 ** 9
    for part in srcset.split(","):
        bits = part.strip().split()
        if not bits:
            continue
        w = 0
        if len(bits) > 1:
            m = re.match(r"([\d.]+)[wx]", bits[1])
            if m:
                w = float(m.group(1))
        if (largest and w > best_w) or (not largest and w < best_w):
            best, best_w = bits[0], w
    return _clean(best, base) if best else None


def img_src(img, base):
    """Best displayable source of an <img>, preferring lazy-load attrs over placeholders."""
    for attr in LAZY_ATTRS:
        u = _clean(img.get(attr), base)
        if u and not (attr == "src" and JUNK_RE.search(u)):
            return u
    for attr in ("data-srcset", "srcset"):
        if img.get(attr):
            u = _srcset_best(img[attr], base, largest=False)
            if u:
                return u
    return _clean(img.get("src"), base)


def img_largest(img, base):
    for attr in ("data-srcset", "srcset"):
        if img.get(attr):
            u = _srcset_best(img[attr], base, largest=True)
            if u:
                return u
    return img_src(img, base)


def _dim(v):
    try:
        return int(re.match(r"\d+", str(v)).group(0))
    except Exception:
        return None


def _too_small(img):
    w, h = _dim(img.get("width")), _dim(img.get("height"))
    return (w is not None and w < 60) or (h is not None and h < 60)


def page_title(soup):
    for sel in ('meta[property="og:title"]', 'meta[name="twitter:title"]'):
        m = soup.select_one(sel)
        if m and m.get("content"):
            return m["content"].strip()
    if soup.title and soup.title.string:
        return soup.title.string.strip()
    h1 = soup.find("h1")
    return h1.get_text(" ", strip=True) if h1 else ""


def scan(url, ua=None):
    """Scan a gallery page.

    Returns items in three groups:
      direct  - thumbnail <a> links straight to an image file (the usual gallery case)
      linked  - thumbnail links to another page (image host viewer page, or a related gallery);
                full-size is unknown until resolved
      inline  - images on the page that aren't wrapped in a link
    """
    r = fetch(url, ua=ua)
    r.raise_for_status()
    base = str(r.url)
    soup = BeautifulSoup(r.text, "lxml")
    base_tag = soup.find("base", href=True)
    if base_tag:
        base = urljoin(base, base_tag["href"])

    items, seen = [], set()
    linked_imgs = set()

    def add(group, thumb, full, page=None, size=None):
        key = full or page
        if not key or key in seen:
            return
        seen.add(key)
        items.append({"id": len(items), "group": group, "thumb": thumb or full,
                      "full": full, "page": page, "size": size})

    for a in soup.find_all("a", href=True):
        img = a.find("img")
        if img is None:
            continue
        linked_imgs.add(id(img))
        if _too_small(img):
            continue
        thumb = img_src(img, base)
        href = _clean(a["href"], base)
        if not thumb or not href or thumb.lower().split("?")[0].endswith(".svg"):
            continue
        size = a.get("data-size")
        if not size and a.get("data-pswp-width") and a.get("data-pswp-height"):
            size = f'{a["data-pswp-width"]}x{a["data-pswp-height"]}'
        if is_image_url(href):
            add("direct", thumb, href, size=size)
        elif href.split("#")[0].rstrip("/") != base.split("#")[0].rstrip("/"):
            add("linked", thumb, None, page=href)

    for img in soup.find_all("img"):
        if id(img) in linked_imgs or _too_small(img):
            continue
        full = img_largest(img, base)
        if not full or JUNK_RE.search(full) or full.lower().endswith(".svg"):
            continue
        add("inline", img_src(img, base), full)

    host = urlparse(base).hostname or ""
    return {"url": base, "title": page_title(soup), "site": host.removeprefix("www."), "items": items}


def resolve_page(page_url, referer=None, ua=None):
    """Find the main (full-size) image on an image-host style viewer page."""
    r = fetch(page_url, referer=referer, ua=ua)
    r.raise_for_status()
    base = str(r.url)
    if r.headers.get("content-type", "").startswith("image/"):
        return base
    soup = BeautifulSoup(r.text, "lxml")
    cands = {}

    def bump(u, score):
        if u and not JUNK_RE.search(u) and not u.lower().endswith(".svg"):
            cands[u] = cands.get(u, 0) + score

    for sel in ('meta[property="og:image"]', 'meta[name="twitter:image"]', 'link[rel="image_src"]'):
        for m in soup.select(sel):
            bump(_clean(m.get("content") or m.get("href"), base), 3)
    for a in soup.find_all("a", href=True):
        href = _clean(a["href"], base)
        if href and is_image_url(href):
            bump(href, 4 if a.find("img") else 2)
    for img in soup.find_all("img"):
        if _too_small(img):
            continue
        u = img_largest(img, base)
        s = 1
        ident = " ".join([img.get("id", ""), " ".join(img.get("class", [])), img.get("alt", "")]).lower()
        if re.search(r"(main|full|big|large|original|image-viewer|show_image|img_?view|picture)", ident):
            s += 4
        if u and re.search(r"(/full/|/big/|/large/|/orig|/images?/)", u):
            s += 1
        w, h = _dim(img.get("width")), _dim(img.get("height"))
        if w and h:
            s += min(w * h / 200_000, 3)
        bump(u, s)
    if not cands:
        return None
    return max(cands.items(), key=lambda kv: kv[1])[0]


def resolve_many(pages, referer=None, ua=None, workers=6):
    def one(p):
        try:
            return p, resolve_page(p, referer=referer, ua=ua), None
        except Exception as e:
            return p, None, str(e)
    with ThreadPoolExecutor(max_workers=workers) as ex:
        return list(ex.map(one, pages))
