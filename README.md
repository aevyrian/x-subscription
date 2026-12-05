**English** · [简体中文](README.zh-CN.md)

# XArchive · 拾存

**Keep the X posts you want to revisit in a library you control.**

XArchive is a self-hosted archive for X (Twitter). Save individual posts or subscribe to authors in your own library, then browse, play, search, and organize the results. Use the web app on its own, or add the optional ScriptCat companion to submit from X.

[Quick start](#quick-start) · [ScriptCat setup](#scriptcat-companion) · [Version tree](docs/VERSIONS.md#english)

## What you can do

- **Archive posts and authors.** Save text, images, and videos from individual posts. Set up recurring author updates and choose a history range when a larger backfill needs confirmation.
- **Make the library yours.** Browse the feed and media viewer, search posts and authors, and use bookmarks, tags, notes, and starred authors to find things again.
- **See what the queue is doing.** Tasks persist across restarts. The queue shows progress and waits, including upstream cooldowns. You can cancel or retry eligible tasks.
- **Share a post when you choose.** Copy the original link or save media locally. A separately configured share origin can serve revocable pages for individual posts without opening the private library.

## See it in use

XA-6 puts Library, Workbench, Search, and Settings in the mobile tab bar. The Library filter sheet updates the list as you choose. Desktop keeps the sidebar and quick search with Ctrl+K (Command+K on macOS).

These screenshots show the web app in Chrome with synthetic data. XA-6 is a source checkpoint, not a native client or a published release.

![Mobile reading feed, 390 px](docs/screenshots/xa6-mobile-feed.png)

![Mobile Library filter sheet, 390 px](docs/screenshots/xa6-mobile-filters.png)

![Settings → About on mobile in dark mode, 390 px](docs/screenshots/xa6-mobile-about.png)

![Desktop library, 1440 px](docs/screenshots/xa6-desktop.png)

## How it works

```text
Web app or ScriptCat → FastAPI → SQLite-backed queue and scheduler
                                      ↓
                                  gallery-dl
                                      ↓
                        Media files + SQLite index → Web library
```

The server downloads and indexes content. There is no X developer API key step. If downloads need an X session, configure its Cookie in the website's X sign-in settings. The Cookie stays on the server and is not passed to ScriptCat. What can be saved depends on X availability, rate limits, and what the session can access. The archive cannot guarantee complete history.

## Quick start

Run these commands from a fresh source checkout or an extracted source archive. Start **one** of the two options below. Both start with local-only access.

### Docker Compose

With Docker Engine and Compose installed, build the checked-out source. The main [Compose file](compose.yaml) requires an explicit image reference, even when the [build override](compose.build.yaml) sets the service image to `xarchive:local`.

On macOS or Linux:

```sh
export XARCHIVE_IMAGE=xarchive:local
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

In Windows PowerShell:

```powershell
$env:XARCHIVE_IMAGE = 'xarchive:local'
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

For a prebuilt release you can access, verify its attachments against `SHA256SUMS.txt`, set `XARCHIVE_IMAGE` to the digest reference in its `IMAGE.txt`, then use `docker compose pull` and `docker compose up -d` with the base template. The [version tree](docs/VERSIONS.md#english) distinguishes release tags from the XA change series.

The Compose template publishes to loopback only and keeps config and downloads together in the `archive-data` named volume. `docker compose down` stops the service. Do not add `-v` unless you intend to delete that volume.

### Run locally with Python 3.12

On macOS or Linux:

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m uvicorn xarchive.app:create_app --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log --timeout-graceful-shutdown 25
```

In Windows PowerShell, with Python 3.12 on PATH:

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn xarchive.app:create_app --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log --timeout-graceful-shutdown 25
```

On Windows the [PowerShell launcher](start.ps1) is also available once the virtual environment is ready. Keep one worker so the scheduler is not duplicated. A local run uses `./data` by default. Set `XARCHIVE_DATA` if you want a different directory. Keep data and backups private.

### First visit

Open `http://127.0.0.1:8787` and set a website password of at least eight characters. The health endpoint is `http://127.0.0.1:8787/health`. After signing in, add an X post or author link. To run downloads that require an X session, set its Cookie on the website only. Do not add it to Compose, source control, or the userscript.

## ScriptCat companion

1. Install ScriptCat in the browser you use for X. In your archive, open **Settings → Connection & extensions** (`设置 → 连接与扩展`) and set a separate connection password of at least eight characters. Do not reuse your website password.
2. Use the **Install / update ScriptCat script** link (`安装 / 更新脚本猫脚本`) on that settings page, or open `/integrations/xarchive.user.js` on your own archive origin. Confirm the install in ScriptCat. The bundled script is version **1.5.0**.
3. Refresh X. In the XArchive panel, open **Connection settings**, enter your archive's base URL and connection password, and choose **Verify and save**. Use trusted HTTPS for an archive reached over the network. HTTP traffic is not encrypted.

The script submits work and can check the selected author's subscription status. It does not receive the X Cookie or management access to the private library. Follow actual download progress in the web queue. Use XArchive only for content you have permission to archive.
