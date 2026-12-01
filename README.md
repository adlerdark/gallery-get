# gallery-get

Scan an image-gallery page, pick thumbnails, and download the **full-size** images they link to.

## Running it
`docker-compose.yml` pulls the ready-made image `ghcr.io/adlerdark/gallery-get:latest` (built by GitHub Actions on
every push to `main`; tag `vX.Y.Z` for versioned images). Paste it into Portainer (Stacks → Add stack → Web editor,
with full paths for the volumes), or:

    docker compose up -d              # http://<server>:8383

Settings in `.env` / Portainer environment variables (all optional): `WEB_PORT` (8383), `CONFIG_PATH` (./config),
`DOWNLOAD_PATH` (./downloads), `PUID`/`PGID` (1000), `AUTH_USER`/`AUTH_PASS` (basic auth).
Settings changed in the UI live in `config/settings.json`.

To build from source instead, replace `image:` with `build: .` and run `docker compose up -d --build`.

## Where files go
- **Browser (default):** the selected images are streamed to Firefox as one ZIP (stored, not compressed), and
  Firefox's Save dialog lets you choose the folder. Turn on Firefox → Settings → Downloads → "Always ask you where to
  save files" so it asks every time. Images that fail are listed in `_failed.txt` inside the ZIP.
- **Files → Firefox downloads:** each image is handed to Firefox's own downloader as a separate file. A web page can't
  choose a subfolder, so they all land in Firefox's download folder. Turn "Always ask" off for this mode, or Firefox
  asks once per file.
- **Server:** files are written under `DOWNLOAD_PATH` on the server.

A web page in Firefox can't pick a local folder and write loose files into it, so ZIP is the way to pick a folder from the web UI. The
Firefox extension will be able to use subfolders of Downloads, as DownThemAll does.

## How scanning works
- **Linked full-size**: `<a href="…jpg"><img …></a>`, the usual gallery layout. Pre-selected.
- **Linked pages**: a thumbnail links to an HTML page, such as an image host's viewer page or a related gallery.
  "Resolve full-size" opens each page and picks the main image (og:image, then the largest or "main" `<img>`).
- **Other images**: `<img>` not inside a link, at its largest `srcset` size.

Lazy-load attributes (`data-src`, `data-original`, …) are preferred over placeholder `src`.
Downloads send the gallery page as `Referer` so hotlink protection doesn't block them. On a 403/503 the request is
retried with `curl_cffi` browser impersonation.

## Not handled yet
Galleries built by JavaScript or behind a login (the Firefox extension will read the rendered DOM), and multi-page galleries.

## API
`POST /api/scan {url}` · `POST /api/resolve {pages, referer}` · `POST /api/zip (form: payload={urls, referer, name})` · `POST /api/download {urls, folder, referer}` ·
`GET /api/jobs/{id}` · `POST /api/jobs/{id}/cancel` · `GET /api/folders?path=` · `GET|PUT /api/settings` · `GET /api/proxy?u=&r=`

## Firefox extension (`extension/`)
The source is in `extension/`. The web UI serves it as `/extension/gallery-get.xpi` (the **🧩 Extension** button): the signed
release build when it has one, otherwise the unsigned source packed with `app/static/style.css`.

- Click the toolbar button, or right-click → "gallery-get: pick images on this page", on a gallery tab. A picker window opens.
- It scans the **live page in your tab**, so galleries built by JavaScript or behind a login work. For galleries that
  load as you scroll, scroll in the tab and press **↻ Rescan**.
- Downloads go through Firefox's own downloader into `Downloads/<folder template>/`, without a prompt per file. The default
  folder is `gallery-get/{site}/{title}`. Firefox only lets extensions save inside the Downloads folder.
- The gallery page is sent as `Referer` on downloads and thumbnails.
- **ZIP (Save As…)** mode: the picker fetches the images, builds a ZIP in memory (stored, not compressed, under 4 GB) and
  opens Firefox's Save As dialog so you choose the folder. Images that fail are listed in `_failed.txt` inside the ZIP.

### Installing
Download the signed `gallery-get-X.Y.Z.xpi` from the [latest release](https://github.com/adlerdark/gallery-get/releases/latest),
or click **🧩 Extension** in the web UI (the Docker image includes the signed build). Open the file in Firefox, or drag it onto a
Firefox window, and confirm. It's signed by Mozilla (unlisted, self-distributed), so regular Firefox installs it permanently.

To install a newer version, download and open the new `.xpi` the same way.

### Releasing (maintainer)
1. Bump `version` in `extension/manifest.json` (Mozilla never signs the same version twice).
2. Commit, then `git tag vX.Y.Z && git push && git push --tags` — the tag must match the manifest version.

The workflow signs the extension with addons.mozilla.org (repo secrets `AMO_JWT_ISSUER` / `AMO_JWT_SECRET`), attaches it to
a GitHub release, and builds `ghcr.io/adlerdark/gallery-get:X.Y.Z` and `:latest` with it inside.
A signed `.xpi` dropped into `config/extension/` is served instead when its version is higher.
