[English](README.md) · **简体中文**

# 拾存 · XArchive

**把想再看的 X 帖子，留在自己掌控的资料库里。**

拾存是一个自托管的 X（Twitter）归档工具。把帖子或博主收进自己的资料库，再浏览、播放、搜索和整理。你可以只用网页，也可以安装可选的 ScriptCat 配套脚本，直接从 X 提交任务。

[快速启动](#快速启动) · [安装 ScriptCat](#scriptcat-配套脚本) · [版本树](docs/VERSIONS.md#简体中文)

## 能做什么

- **保存帖子和博主。** 保存单帖的文字、图片和视频。可为博主设置定期更新，补录范围较大时可按提示确认历史范围。
- **整理自己的资料库。** 用信息流和媒体查看器浏览，在帖子和博主中搜索，用书签、标签、备注和星标博主找回想看的内容。
- **看清队列在做什么。** 任务重启后仍保留。队列显示进度和等待原因，包括上游冷却。符合条件的任务可以取消或重试。
- **需要时只分享一帖。** 可以复制原帖链接或保存媒体。另行配置独立的分享入口后，可以创建可撤销的单帖分享页，不必开放私有资料库。

## 实际界面

XA-6 在手机底栏提供媒体库、工作台、搜索和设置。媒体库筛选面板在选择条件时即时更新列表。桌面保留侧栏和 Ctrl+K 快速搜索（macOS 为 Command+K）。

截图来自使用合成数据的 Chrome 网页。XA-6 是源码检查点，不是原生客户端或已发布的版本。

![手机阅读流，宽 390 像素](docs/screenshots/xa6-mobile-feed.png)

![手机媒体库筛选面板，宽 390 像素](docs/screenshots/xa6-mobile-filters.png)

![手机深色设置的「关于」页，宽 390 像素](docs/screenshots/xa6-mobile-about.png)

![桌面资料库，宽 1440 像素](docs/screenshots/xa6-desktop.png)

## 工作方式

```text
归档网页或 ScriptCat → FastAPI → 基于 SQLite 的持久队列与调度器
                                          ↓
                                      gallery-dl
                                          ↓
                             媒体文件 + SQLite 索引 → 网页资料库
```

下载和索引都在服务器执行，无需设置 X 开发者 API Key。如果下载需要 X 登录状态，在网站的 X 登录状态设置中填写 Cookie。Cookie 留在服务器端，不会传给 ScriptCat。能保存哪些内容取决于 X 的可用性、限流和当前登录状态的访问权限，不能保证完整历史。

## 快速启动

在新检出的源码目录或解压后的源码包目录执行以下命令。两种方式**选其一**，默认都只能从本机访问。

### Docker Compose

安装 Docker Engine 和 Compose 后，从当前源码构建。[主 Compose 文件](compose.yaml)要求显式提供镜像引用，即使[构建覆盖文件](compose.build.yaml)会把服务镜像设为 `xarchive:local`，也需要设置。

macOS 或 Linux：

```sh
export XARCHIVE_IMAGE=xarchive:local
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

Windows PowerShell：

```powershell
$env:XARCHIVE_IMAGE = 'xarchive:local'
docker compose -f compose.yaml -f compose.build.yaml up -d --build
```

若使用你有权访问的预构建发行版，先按 `SHA256SUMS.txt` 校验附件，将 `XARCHIVE_IMAGE` 设为该版本 `IMAGE.txt` 中的镜像摘要引用，再用基础模板执行 `docker compose pull` 和 `docker compose up -d`。[版本树](docs/VERSIONS.md#简体中文)区分发行标签与 XA 改进系列。

Compose 模板仅绑定本机回环地址，配置和下载保存在 `archive-data` 命名卷。用 `docker compose down` 停服务。除非要删除这个数据卷，否则不要加 `-v`。

### 用 Python 3.12 本地运行

macOS 或 Linux：

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python -m uvicorn xarchive.app:create_app --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log --timeout-graceful-shutdown 25
```

Windows PowerShell，确保 PATH 中的 Python 是 3.12：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn xarchive.app:create_app --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log --timeout-graceful-shutdown 25
```

Windows 上准备好虚拟环境后，也可以使用 [PowerShell 启动脚本](start.ps1)。请保持单 worker，避免重复调度。本地默认用 `./data`，可通过 `XARCHIVE_DATA` 改到其他目录。数据和备份应私下保管。

### 首次访问

打开 `http://127.0.0.1:8787` 并设置至少 8 个字符的网站密码。健康检查入口是 `http://127.0.0.1:8787/health`。登录后可以添加 X 帖子或博主链接。需要登录状态的下载，只在网站填写 X Cookie，不要写进 Compose、代码仓库或用户脚本。

## ScriptCat 配套脚本

1. 在浏览 X 的浏览器里安装 ScriptCat（脚本猫）。在归档网站打开**设置 → 连接与扩展**，单独设置至少 8 个字符的连接密码，不要复用网站密码。
2. 从设置页点击**安装 / 更新脚本猫脚本**，也可打开自己归档网站上的 `/integrations/xarchive.user.js`。在 ScriptCat 中确认安装。随站脚本的版本为 **1.5.0**。
3. 刷新 X，在拾存浮窗打开**连接设置**，输入归档网站根地址和连接密码，点击**验证并保存**。通过网络访问归档站时请用受信任的 HTTPS。HTTP 不加密。

脚本可以提交任务、查询当前博主的订阅状态，不会收到 X Cookie，也没有私有资料库的管理权限。实际下载进度请到网页队列查看。请只归档你有权保存的内容。
