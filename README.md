# 拾存 · X 下载与归档

单个服务提供私人归档界面、统一 API、SQLite 持久队列、日历更新计划和 gallery-dl 下载。没有复制旧 Git 历史，私有运行配置不进入源码或 Git。

## 本地启动（Python 3.12+）

本工作目录已准备好 `.venv`，PowerShell 运行 `./start.ps1`，打开 http://127.0.0.1:8787 。第一次设置网站密码，再在「设置与连接」填写 X Cookie。

新副本先运行：
```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.txt
./start.ps1
```
终端按 Ctrl+C 停止。Linux 可用 `.venv/bin/python -m uvicorn xarchive.app:create_app --factory --host 127.0.0.1 --port 8787 --workers 1`。

## Docker

安装 Docker 的机器执行 `docker compose up -d --build`，访问同一地址。停止用 `docker compose down`，数据卷会保留；不要加 `-v`，它会删除数据卷。镜像名 `xarchive:local`，需要打包文件时用 `docker save -o xarchive.tar xarchive:local`。

`archive-data` 卷挂载 `/data`：`config/` 保存数据库、设置和下载去重库；`downloads/` 保存媒体及每帖 JSON。替换镜像继续挂同一个卷。服务停止后备份整个卷。默认仅本机访问；跨设备使用需在设置密码后自行调整端口绑定，并通过自己的 HTTPS 入口访问。

## 日常使用

- 网站添加帖子或博主，默认下载全部可读取的内容；没有数量选项。支持图片、视频、纯文字帖、书签、标签、备注、搜索与筛选。
- 首页始终单列，默认全库随机混排，也可在顶部选择发帖时间新到旧或旧到新，一轮内分页稳定。「换一批」重新随机。首页和计划共用适配4K的阅读宽度，信息流保持单列；界面跟随系统深浅色，顶部导航、独立卡片与精选侧栏共用统一排版。右栏随滚动方向停留在可见范围；图片预览完整适配，点击进入纯媒体查看。博主点星标进入精选，桌面右栏或窄屏「精选」可直达。
- 点击帖子头像打开这条 X 原文；点击图片进入纯媒体全屏查看，左右按钮、方向键或手机滑动切换同帖媒体，Esc 关闭。原帖文字在信息流完整显示。
- 三个点打开分享菜单：复制 X 原帖链接、保存原媒体文件，或生成无需登录的独立本站分享页。外网链接只公开这条帖子的原文和媒体，不含私人备注、标签或其他归档；可随时停止分享，已下载的副本无法收回。
- 任务依次执行，失败退避重试（最多 3 次），可以取消或手动重试。重启重新扫描未完成对象，gallery-dl 跳过已有媒体。
- 「计划」支持头像旁点星标、星标优先或只看星标，并可按下次更新时间或博主名称排列；与博主精选共用标记。更新频率只有每月、每周、每天和一次性，默认每月。每月按日历日期计算，月末取目标月份最后一天；使用 Asia/Taipei 时间。单帖始终只下载一次。
- gallery-dl 使用完整时间线并接续搜索较旧内容，受 X 可见性及平台返回范围限制。遇限流等待恢复，可取消；默认没有整任务时限，单次网络请求仍有超时。下载过程中每 5 秒更新本地索引。
- 在「连接与扩展」设置自己的连接密码；其他浏览器安装脚本后刷新 X，在浮窗填写网站地址和同一个密码，点击「验证并保存」。只有服务端验证通过才显示已连接，错误密码不会保存。已有旧版连接继续兼容，可在旧版连接管理中撤销。
- Cookie 支持请求头或 Netscape cookies.txt 内容；接口不会返回 Cookie。浮窗独立凭据不允许访问网站设置和媒体文件。

## 代码与检查

`xarchive/app.py` 接口与认证；`store.py` 数据和队列；`worker.py` 调度；`engine.py` 调用 gallery-dl；`library.py` 索引；`static/` 网站；`integration/` 浮窗。

安装 `requirements-dev.txt` 后执行 `.venv/Scripts/python.exe -m unittest discover -s tests -v`；JavaScript 用 `node --check` 检查。引擎参数参考 [gallery-dl 官方文档](https://gdl-org.github.io/docs/configuration.html)。

已试跑 API、队列、日历计划、升级后登录与收藏保留、实际 gallery-dl 下载及去重、桌面/手机尺寸网页。此前 ego 的真实 ScriptCat 1.2.0 已接飞牛并验证单帖和博主订阅：NASA图帖2112959650551173522、SpaceX视频帖2112502543947325773各新增1帖/1文件，NAS落盘及网页播放通过。当前脚本为1.4.0，按钮在X的Grok按钮上方，尺寸、间距和颜色跟随原生按钮；已在真实面板验证错误密码拒绝、旧连接验证成功，3840/1920/480宽度位置正常。固定连接密码的设置、正向提交、改密失效及权限隔离有自动检查；实际个人密码由用户自行设置，Chrome新密码连接尚待本人填写后实测。手机仅模拟尺寸，没有推送或合并。

本轮飞牛通过 `config/updates/20261023-scriptcat/` 的3个只读文件挂载运行连接密码和脚本更新，Compose及原文件已备份在 `config/backups/20261023-scriptcat-native/`。重新创建容器会保留更新；后续替换Compose或移除这些挂载前，先确认镜像包含现行源码。

## 飞牛现行部署

入口 `http://10.0.0.10:8787`，现行 Compose 在 `/vol1/1000/Docker/XArchive/compose.yaml`，模板为 `compose.nas.yaml`。只绑定 NAS 局域网地址，旧 Reader 的 9090 不变。
新版配置在该目录 `config/`，新下载在 `/vol3/1000/影视/XArchive/downloads`；旧 `/vol3/1000/影视/x/twitter` 只读挂载为 `/legacy`，由 `XARCHIVE_LEGACY_MEDIA` 指定。备份须分别保留新配置、新媒体和旧媒体；旧容器及旧目录未修改或停用。
迁移前订阅、去重库和新库备份在新项目 `backups/20261022-before-migration/`，含登录信息，不公开。停止新版用 `docker compose -f /vol1/1000/Docker/XArchive/compose.yaml down`，不加 `-v`；这不会停止旧 Reader 或 gallery-dl。
NAS 保留了离线安装包及 `source/Dockerfile.offline`，无需重建旧下载器。浮窗默认站点及更新地址指向上述 NAS 地址；已在 ego 脚本猫配置独立连接，Cookie 不进入脚本。当前镜像 `xarchive:2026.10.23-gallery`，本次更新前新版数据库、源码和Compose备份在 `backups/20261023-before-gallery-design/`；此前备份也保留。

分享域名 `https://x-share.522661.xyz` 由专用 `xarchive-share-tunnel` 连接，仅开放 `/s/…` 单帖和配套静态文件，无新增宿主机监听端口。`XARCHIVE_SHARE_ORIGIN` 指定 HTTPS 分享根地址；未设置时禁止新建分享。连接器使用已有私有认证文件，只读挂载，不能提交或公开。停止外网入口用 `docker compose stop share-tunnel`，不影响局域网网站。NAS DNS 会改写 Tunnel 节点，因此仅此连接器固定官方节点并使用 HTTP/2；恢复正常 DNS 后可移除 `extra_hosts`。

恢复上版只需把备份中的 Compose 和源码恢复，再更新新版 archive 服务；上一版镜像 `xarchive:2026.10.23-sharing` 保留，分享连接器无需改动。通常只回退程序，保留当前数据库及下载，避免丢失后来新增内容。

本轮通过 ego 验证完整图片、切图和头像原帖跳转；独立 HTTPS 分享的匿名原图下载、视频播放、权限隔离及停止分享均通过。测试分享已撤销。

2026-10-22 升级前的本地数据库备份：`.work/rework-20261022/before-v2.sqlite3`，包含私有登录信息，不入 Git。恢复前停止服务；当前媒体文件保持原位。

Cookie 保存在私有数据卷的 SQLite 中，备份也包含登录信息。当前每次任务后扫描该博主目录，超大仓库后续再做增量索引。
