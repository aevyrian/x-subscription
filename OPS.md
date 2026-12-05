# XArchive 运维

基本版继承 rebuild 的 a455609fb49304ee3e0012126813ec2d03df5fb0，飞牛对应镜像标签 xarchive:rebuild-a455609。生产镜像摘要从现场记录验证。本次 PR 不换镜像、不重启。ScriptCat 1.5.0 的 SHA-256 为 455976186912281ab068bba9146f935029d26fd4f4102d7468cdda289c594d40。

Python 3.12 安装 requirements-dev.txt 后执行 python -B -m unittest discover -s tests -v。Node 22 执行 node --test tests/*.mjs。PR 构建本地镜像、不推 registry。正式发行验证版本标签、实际解析的 Compose 镜像及测试后才构建发布候选，并按不可变摘要验收及提升标签。ScriptCat 下载入口须单独核对实际响应字节。

设置「关于」的网站版本来自发行构建传入的 `XARCHIVE_VERSION`（与 OCI 版本标签共用已校验的发行版本），未标记的本地构建不猜测版本。ScriptCat 版本取本站安装入口所提供脚本的 `@version`，不代表浏览器已装版本。

Compose 明确提供 XARCHIVE_IMAGE，生产优先用已验证的 digest；构建覆盖使用 xarchive:local。真实 NAS 挂载、配置和凭据不入库。发布前备份原入口、镜像标识、配置，并作 SQLite 一致性备份。回退恢复程序、配置指针或原入口，不覆盖数据库或媒体。

本机两个历史源码目录是独立 Git 工作区。start.ps1 切到其脚本目录，未配置 XARCHIVE_DATA 时应用默认用相对 data。更换源码目录前，须只读确认现用启动项、环境及解析出的绝对数据目录与原运行路径相同。新入口用原数据绝对路径；无法确认则保留原入口，不能以新空库取代。快照、原型和数据均不进入公开仓库。本 PR 不切换本机入口，旧入口保留用于回退。
