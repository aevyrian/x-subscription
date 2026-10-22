# 拾存 · X 下载与归档

单个服务提供 X 风格时间线、统一 API、SQLite 持久队列、日历更新计划和 gallery-dl 下载。旧项目仅作参考，没有复制其 Git 历史或私有配置。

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
- 任务依次执行，失败退避重试（最多 3 次），可以取消或手动重试。重启重新扫描未完成对象，gallery-dl 跳过已有媒体。
- 更新频率只有每月、每周、每天和一次性，默认每月。每月按日历日期计算，月末取目标月份最后一天；使用 Asia/Taipei 时间。单帖始终只下载一次。
- gallery-dl 使用完整时间线并接续搜索较旧内容，受 X 可见性及平台返回范围限制。遇限流等待恢复，可取消；默认没有整任务时限，单次网络请求仍有超时。下载过程中每 5 秒更新本地索引。
- 设置中安装 ScriptCat 脚本、生成连接凭据；浮窗填写网站根地址与凭据，可下载帖子、推送博主、添加订阅、打开归档。凭据可撤销。
- Cookie 支持请求头或 Netscape cookies.txt 内容；接口不会返回 Cookie。浮窗独立凭据不允许访问网站设置和媒体文件。

## 代码与检查

`xarchive/app.py` 接口与认证；`store.py` 数据和队列；`worker.py` 调度；`engine.py` 调用 gallery-dl；`library.py` 索引；`static/` 网站；`integration/` 浮窗。

安装 `requirements-dev.txt` 后执行 `.venv/Scripts/python.exe -m unittest discover -s tests -v`；JavaScript 用 `node --check` 检查。引擎参数参考 [gallery-dl 官方文档](https://gdl-org.github.io/docs/configuration.html)。

已试跑 API、队列、日历计划、升级后登录与收藏保留、实际 gallery-dl 下载及去重、X 风格桌面/手机网页和合成页面浮窗；已使用用户提供的 X Cookie 检查真实单帖，已有帖子正常跳过。真实 ScriptCat 扩展仍待联调。本机无 Docker，镜像未构建或运行。未推送、合并或部署。

2026-10-22 升级前的本地数据库备份：`.work/rework-20261022/before-v2.sqlite3`，包含私有登录信息，不入 Git。恢复前停止服务；当前媒体文件保持原位。

Cookie 保存在私有数据卷的 SQLite 中，备份也包含登录信息。当前每次任务后扫描该博主目录，超大仓库后续再做增量索引。
