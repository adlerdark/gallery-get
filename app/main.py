"""gallery-get: scan an image gallery page and bulk-download the full-size images."""

import base64
import json
import mimetypes
import os
import re
import secrets
import threading
import time
import uuid
import zipfile
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path
from urllib.parse import quote, unquote, urlparse

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import scraper

DOWNLOAD_ROOT = Path(os.environ.get("DOWNLOAD_ROOT", "/downloads")).resolve()
CONFIG_DIR = Path(os.environ.get("CONFIG_DIR", "/config"))
SETTINGS_FILE = CONFIG_DIR / "settings.json"
STATIC_DIR = Path(__file__).parent / "static"
EXTENSION_DIR = Path(os.environ.get("EXTENSION_DIR", Path(__file__).parent / "extension"))
SIGNED_DIR = Path(os.environ.get("SIGNED_EXTENSION_DIR", Path(__file__).parent / "extension-signed"))
AUTH_USER = os.environ.get("AUTH_USER", "")
AUTH_PASS = os.environ.get("AUTH_PASS", "")

DEFAULT_SETTINGS = {
    "save_mode": "zip",                    # zip (one ZIP via the browser) | files (each file to the browser's
                                           # downloads) | server (folder on the server)
    "zip_template": "{title}",             # ZIP file name (browser mode)
    "zip_subfolder": True,                 # put files in a folder inside the ZIP, so extracting makes one folder
    "folder_template": "{site}/{title}",   # server mode: relative to the downloads root
    "filename_mode": "original",           # original | numbered | numbered_original
    "on_exists": "skip",                   # skip | rename | overwrite
    "concurrency": 4,
    "select_groups": ["direct"],           # groups pre-selected after a scan
    "user_agent": scraper.DEFAULT_UA,
}

app = FastAPI(title="gallery-get")
_settings_lock = threading.Lock()


# ── auth (optional) ──────────────────────────────────────────────────────────
@app.middleware("http")
async def basic_auth(request: Request, call_next):
    if AUTH_USER and AUTH_PASS and request.url.path != "/api/health":
        ok = False
        h = request.headers.get("authorization", "")
        if h.lower().startswith("basic "):
            try:
                u, _, p = base64.b64decode(h[6:]).decode().partition(":")
                ok = secrets.compare_digest(u, AUTH_USER) and secrets.compare_digest(p, AUTH_PASS)
            except Exception:
                ok = False
        if not ok:
            return Response(status_code=401, headers={"WWW-Authenticate": 'Basic realm="gallery-get"'})
    return await call_next(request)


# ── settings ─────────────────────────────────────────────────────────────────
def load_settings():
    s = dict(DEFAULT_SETTINGS)
    try:
        s.update(json.loads(SETTINGS_FILE.read_text()))
    except Exception:
        pass
    return s


def save_settings(s):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(s, indent=2))
    tmp.replace(SETTINGS_FILE)


@app.get("/api/settings")
def get_settings():
    return {**load_settings(), "download_root": str(DOWNLOAD_ROOT)}


@app.put("/api/settings")
def put_settings(body: dict):
    with _settings_lock:
        s = load_settings()
        for k in DEFAULT_SETTINGS:
            if k in body:
                s[k] = body[k]
        s["concurrency"] = max(1, min(16, int(s.get("concurrency") or 4)))
        s["zip_subfolder"] = bool(s.get("zip_subfolder"))
        save_settings(s)
    return get_settings()


# ── paths ────────────────────────────────────────────────────────────────────
def safe_name(s, maxlen=120):
    s = unquote(s or "")
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", s)
    s = re.sub(r"\s+", " ", s).strip(" .")
    return s[:maxlen].rstrip(" .") or "untitled"


def resolve_folder(rel):
    """Map a user-supplied relative folder to an absolute path inside DOWNLOAD_ROOT."""
    rel = (rel or "").strip().strip("/")
    parts = [safe_name(p) for p in re.split(r"[\\/]+", rel) if p.strip() and p.strip() not in (".", "..")]
    p = DOWNLOAD_ROOT.joinpath(*parts).resolve()
    if p != DOWNLOAD_ROOT and DOWNLOAD_ROOT not in p.parents:
        raise HTTPException(400, "Folder must be inside the downloads root")
    return p


def render_template(tpl, site, title):
    title = re.sub(r"\s+[|–—-]\s+(?!.*\s[|–—-]\s).*$", "", title or "").strip() or title  # drop " - SiteName" suffix
    out = (tpl or "{site}/{title}").replace("{site}", safe_name(site or "site")) \
        .replace("{title}", safe_name(title or "gallery")) \
        .replace("{date}", date.today().isoformat())
    return "/".join(safe_name(p) for p in out.split("/") if p.strip())


@app.get("/api/folders")
def list_folders(path: str = ""):
    p = resolve_folder(path)
    if not p.exists():
        return {"path": path.strip("/"), "exists": False, "folders": []}
    dirs = sorted((d.name for d in p.iterdir() if d.is_dir() and not d.name.startswith(".")), key=str.lower)
    rel = "" if p == DOWNLOAD_ROOT else str(p.relative_to(DOWNLOAD_ROOT))
    return {"path": rel, "exists": True, "folders": dirs}


# ── scanning ─────────────────────────────────────────────────────────────────
class ScanReq(BaseModel):
    url: str


@app.post("/api/scan")
def scan(req: ScanReq):
    url = req.url.strip()
    if not re.match(r"^https?://", url):
        url = "https://" + url
    s = load_settings()
    try:
        res = scraper.scan(url, ua=s["user_agent"])
    except Exception as e:
        raise HTTPException(502, f"Could not load page: {e}")
    res["folder"] = render_template(s["folder_template"], res["site"], res["title"])
    res["zip_name"] = safe_name(render_template(s["zip_template"] or "{title}", res["site"], res["title"])
                                .replace("/", " - "))
    return res


class ResolveReq(BaseModel):
    pages: list[str]
    referer: str | None = None


@app.post("/api/resolve")
def resolve(req: ResolveReq):
    s = load_settings()
    out = scraper.resolve_many(req.pages[:500], referer=req.referer, ua=s["user_agent"])
    return {"results": [{"page": p, "full": f, "error": e} for p, f, e in out]}


@app.get("/api/proxy")
def proxy(u: str, r: str | None = None, dl: int = 0, i: int = 1, n: int = 1):
    """Image proxy: sends the gallery as Referer so hotlink-protected images load.

    With dl=1 the response is an attachment named per the file-name setting (i/n = position in the
    selection), so the browser hands it to its own downloader.
    """
    if not re.match(r"^https?://", u):
        raise HTTPException(400, "bad url")
    try:
        resp = scraper.fetch(u, referer=r, ua=load_settings()["user_agent"], stream=True, timeout=20,
                             accept="image/avif,image/webp,image/*,*/*;q=0.8")
    except Exception as e:
        raise HTTPException(502, str(e))
    ctype = resp.headers.get("content-type", "application/octet-stream")
    if resp.status_code >= 400 or (dl and ctype.startswith("text/html")):
        resp.close()
        raise HTTPException(resp.status_code if resp.status_code >= 400 else 502, "upstream error")
    headers = {"Cache-Control": "private, max-age=86400"}
    if dl:
        fn = _target_name(u, i, n, ctype, load_settings()["filename_mode"])
        ascii_fn = fn.encode("ascii", "replace").decode().replace("?", "_").replace('"', "")
        headers["Content-Disposition"] = f"attachment; filename=\"{ascii_fn}\"; filename*=UTF-8''{quote(fn)}"
        if resp.headers.get("content-length"):
            headers["Content-Length"] = resp.headers["content-length"]

    def body():
        try:
            for chunk in resp.iter_content(64 * 1024):
                yield chunk
        finally:
            resp.close()
    return StreamingResponse(body(), media_type=ctype, headers=headers)


# ── downloading ──────────────────────────────────────────────────────────────
JOBS: dict[str, dict] = {}
CT_EXT = {"image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp",
          "image/avif": ".avif", "image/bmp": ".bmp", "image/heic": ".heic"}


class DownloadReq(BaseModel):
    urls: list[str]
    folder: str
    referer: str | None = None


def _target_name(url, idx, total, ctype, mode):
    base = safe_name(os.path.basename(urlparse(url).path)) or "image"
    stem, ext = os.path.splitext(base)
    if not ext or not scraper.IMG_EXT_RE.search(ext):
        ext = CT_EXT.get((ctype or "").split(";")[0].strip()) or mimetypes.guess_extension(ctype or "") or ".jpg"
        stem = base
    width = max(3, len(str(total)))
    if mode == "numbered":
        return f"{idx:0{width}d}{ext}"
    if mode == "numbered_original":
        return f"{idx:0{width}d}_{stem}{ext}"
    return f"{stem}{ext}"


def _unique(path: Path, claimed: set):
    n, cand = 2, path
    while cand.exists() or cand in claimed:
        cand = path.with_name(f"{path.stem} ({n}){path.suffix}")
        n += 1
    return cand


def _run_job(job_id, urls, folder: Path, referer, s):
    job = JOBS[job_id]
    folder.mkdir(parents=True, exist_ok=True)
    claimed, lock = set(), threading.Lock()

    def one(idx_url):
        idx, url = idx_url
        f = job["files"][idx - 1]
        if job["cancel"]:
            f["status"] = "cancelled"
            return
        f["status"] = "downloading"
        part = None
        try:
            # Cheap pre-check for skip when the name is known from the URL alone
            guess = folder / _target_name(url, idx, len(urls), None, s["filename_mode"])
            if s["on_exists"] == "skip" and scraper.IMG_EXT_RE.search(guess.name) and guess.exists():
                f.update(status="skipped", name=guess.name)
                return
            with scraper.fetch(url, referer=referer, ua=s["user_agent"], stream=True, timeout=60,
                               accept="image/avif,image/webp,image/*,*/*;q=0.8") as r:
                if r.status_code >= 400:
                    raise RuntimeError(f"HTTP {r.status_code}")
                ctype = r.headers.get("content-type", "")
                if ctype.startswith("text/html"):
                    raise RuntimeError("got an HTML page instead of an image (hotlink protection?)")
                target = folder / _target_name(url, idx, len(urls), ctype, s["filename_mode"])
                with lock:
                    if target.exists() or target in claimed:
                        if s["on_exists"] == "skip" and target.exists():
                            f.update(status="skipped", name=target.name)
                            return
                        if s["on_exists"] == "rename" or target in claimed:
                            target = _unique(target, claimed)
                    claimed.add(target)
                part = target.with_name(target.name + ".part")
                n = 0
                with open(part, "wb") as fh:
                    for chunk in r.iter_content(256 * 1024):
                        if job["cancel"]:
                            raise RuntimeError("cancelled")
                        fh.write(chunk)
                        n += len(chunk)
                part.replace(target)
                f.update(status="done", name=target.name, bytes=n)
                job["bytes"] += n
        except Exception as e:
            f.update(status="cancelled" if job["cancel"] else "error", error=str(e))
            if part is not None:
                part.unlink(missing_ok=True)

    with ThreadPoolExecutor(max_workers=s["concurrency"]) as ex:
        list(ex.map(one, enumerate(urls, start=1)))
    job["state"] = "cancelled" if job["cancel"] else "finished"
    job["finished_at"] = time.time()


@app.post("/api/download")
def download(req: DownloadReq):
    urls = list(dict.fromkeys(u for u in req.urls if re.match(r"^https?://", u)))
    if not urls:
        raise HTTPException(400, "No images selected")
    folder = resolve_folder(req.folder)
    s = load_settings()
    job_id = uuid.uuid4().hex[:12]
    JOBS[job_id] = {
        "id": job_id, "state": "running", "cancel": False, "bytes": 0, "started_at": time.time(),
        "folder": str(folder.relative_to(DOWNLOAD_ROOT)) if folder != DOWNLOAD_ROOT else "",
        "files": [{"url": u, "status": "queued"} for u in urls],
    }
    threading.Thread(target=_run_job, args=(job_id, urls, folder, req.referer, s), daemon=True).start()
    return {"job": job_id}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "no such job")
    counts = {}
    for f in job["files"]:
        counts[f["status"]] = counts.get(f["status"], 0) + 1
    return {**job, "counts": counts, "total": len(job["files"])}


@app.post("/api/jobs/{job_id}/cancel")
def job_cancel(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "no such job")
    job["cancel"] = True
    return {"ok": True}


class _ZipSink:
    """Write-only, non-seekable buffer: zipfile writes into it, the response drains it."""
    def __init__(self):
        self.buf, self.pos = bytearray(), 0

    def write(self, b):
        self.buf += b
        self.pos += len(b)
        return len(b)

    def tell(self):
        return self.pos

    def seekable(self):
        return False

    def flush(self):
        pass

    def drain(self):
        out = bytes(self.buf)
        self.buf.clear()
        return out


def _fetch_image(url, referer, ua):
    with scraper.fetch(url, referer=referer, ua=ua, stream=True, timeout=60,
                       accept="image/avif,image/webp,image/*,*/*;q=0.8") as r:
        if r.status_code >= 400:
            raise RuntimeError(f"HTTP {r.status_code}")
        ctype = r.headers.get("content-type", "")
        if ctype.startswith("text/html"):
            raise RuntimeError("got an HTML page instead of an image (hotlink protection?)")
        return b"".join(r.iter_content(256 * 1024)), ctype


@app.post("/api/zip")
async def download_zip(request: Request):
    """Stream the selected images to the browser as one ZIP (stored, not compressed: JPEGs don't shrink).

    Takes a normal form post with a `payload` JSON field so the browser treats the response as a
    file download and shows its Save dialog right away.
    """
    form = await request.form()
    try:
        p = json.loads(form.get("payload") or "{}")
    except ValueError:
        raise HTTPException(400, "bad payload")
    urls = list(dict.fromkeys(u for u in p.get("urls", []) if re.match(r"^https?://", u)))
    if not urls:
        raise HTTPException(400, "No images selected")
    s = load_settings()
    name = safe_name(p.get("name") or "gallery")
    prefix = name + "/" if s["zip_subfolder"] else ""
    referer, ua, conc = p.get("referer"), s["user_agent"], s["concurrency"]

    def gen():
        sink = _ZipSink()
        zf = zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED)
        used, errors, now = set(), [], time.localtime()[:6]
        work = iter(enumerate(urls, start=1))
        with ThreadPoolExecutor(max_workers=conc) as ex:
            pending = deque()

            def fill():
                while len(pending) < conc * 2:
                    nxt = next(work, None)
                    if nxt is None:
                        return
                    pending.append((*nxt, ex.submit(_fetch_image, nxt[1], referer, ua)))

            fill()
            while pending:
                idx, url, fut = pending.popleft()
                try:
                    data, ctype = fut.result()
                    fname = _target_name(url, idx, len(urls), ctype, s["filename_mode"])
                    stem, ext = os.path.splitext(fname)
                    n = 2
                    while fname.lower() in used:
                        fname, n = f"{stem} ({n}){ext}", n + 1
                    used.add(fname.lower())
                    zf.writestr(zipfile.ZipInfo(prefix + fname, date_time=now), data)
                except Exception as e:
                    errors.append(f"{url}\t{e}")
                fill()
                yield sink.drain()
        if errors:
            zf.writestr(zipfile.ZipInfo(prefix + "_failed.txt", date_time=now),
                        "Could not download:\n" + "\n".join(errors) + "\n")
        zf.close()
        yield sink.drain()

    fn = name + ".zip"
    ascii_fn = fn.encode("ascii", "replace").decode().replace("?", "_").replace('"', "")
    disp = f"attachment; filename=\"{ascii_fn}\"; filename*=UTF-8''{quote(fn)}"
    return StreamingResponse(gen(), media_type="application/zip", headers={"Content-Disposition": disp})


# ── Firefox extension ───────────────────────────────────────────────────────
def _extension_version():
    try:
        return json.loads((EXTENSION_DIR / "manifest.json").read_text())["version"]
    except Exception:
        return "0"


def _xpi_version(p):
    m = re.search(r"(\d+)\.(\d+)\.(\d+)", p.name)
    return tuple(int(x) for x in m.groups()) if m else (0, 0, 0)


def _signed_xpi():
    """Newest signed build: the one built into the image (from the GitHub release) or one dropped into <config>/extension/."""
    found = [p for d in (SIGNED_DIR, CONFIG_DIR / "extension") if d.is_dir() for p in d.glob("*.xpi")]
    return max(found, key=lambda p: (_xpi_version(p), p.stat().st_mtime)) if found else None


@app.get("/extension/gallery-get.xpi")
def extension_xpi():
    """Serve the newest signed build; with none, pack the unsigned source."""
    signed = _signed_xpi()
    if signed:
        return FileResponse(signed, media_type="application/x-xpinstall", filename=signed.name)
    import io
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(EXTENSION_DIR.rglob("*")):
            if f.is_file() and not f.name.startswith("."):
                z.write(f, f.relative_to(EXTENSION_DIR).as_posix())
        z.write(STATIC_DIR / "style.css", "style.css")  # the picker shares the web UI's styles
    return Response(buf.getvalue(), media_type="application/x-xpinstall", headers={
        "Content-Disposition": f'attachment; filename="gallery-get-{_extension_version()}-unsigned.xpi"'})


@app.get("/api/extension")
def extension_info():
    signed = _signed_xpi()
    if signed:  # report the version of the file actually served
        return {"version": ".".join(map(str, _xpi_version(signed))), "signed": True, "source_version": _extension_version()}
    return {"version": _extension_version(), "signed": False, "source_version": _extension_version()}


@app.get("/api/health")
def health():
    return {"ok": True}


@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html")


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
