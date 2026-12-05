# XArchive version tree · 拾存版本树

[English](#english) · [简体中文](#简体中文)

## English

[Home](../README.md)

```text
XArchive
├─ Historical website releases   v1.0.12 → v1.0.13 → v1.0.14
└─ Rebuild source line            XA-1 → XA-2 → XA-3 → XA-4 → XA-5 → XA-6 preview
   └─ ScriptCat companion         1.5.0 (separate version, unchanged in XA-5 and XA-6)
```

The website releases above are historical Git tags on a separate line. The XA labels describe changes on the rebuild line, not website release tags. XA-6 is a preview and does not announce a new website tag, a new ScriptCat release, or a published image.

| Checkpoint | What changed | Evidence |
| --- | --- | --- |
| XA-1 | An automatic batch that has already started can resume in the next eligible window after yielding, rather than being redistributed with work that has never started. The queue gives explicit feedback when an archived post is submitted again. | `ab8b6fb` and `1e50d67` |
| XA-2 | Failure to remove a temporary snapshot no longer masks an observed upstream rate limit or authentication failure. Shared cooldown and recovery handling are preserved. Returning from a viewer or detail page also restores browsing context. | `7fd202b` and `5b1f978` |
| XA-3 | Task queries report when active work blocks a retry, and the retry path checks the same condition to avoid duplicate work. Read-only library inspection reports indexing and media issues without applying repairs. | `a1ce548` and `ef1d768` |
| XA-4 | **Settings → About** separates the website build version from the version of the ScriptCat file served by that site. An unversioned source build does not claim a release version. | `4ea5012` |
| XA-5 preview | SwiftUI-inspired web preview, light desktop library and dark mobile settings screenshots, and equivalent English and Simplified Chinese home pages. | [Desktop library](screenshots/xa5-desktop-library.png) · [Mobile settings](screenshots/xa5-mobile-settings.png) · [English home](../README.md) · [Chinese home](../README.zh-CN.md) |
| XA-6 preview | Four mobile destinations, immediate filters in a bottom sheet, a non-modal Search page, and a single desktop toolbar row. Settings keeps separate site and ScriptCat versions. | [Mobile feed](screenshots/xa6-mobile-feed.png) · [Filters](screenshots/xa6-mobile-filters.png) · [About](screenshots/xa6-mobile-about.png) · [Desktop](screenshots/xa6-desktop.png) |

The build and packaging workflow describes Linux amd64/arm64 container images and provides `IMAGE.txt` and `SHA256SUMS.txt` with its release attachments. Those are the metadata for verifying a release you can access, not a claim that its images can be pulled anonymously.

The companion is versioned independently. The rebuild line contains the `scriptcat-v1.5.0` tag at `a455609`. XA-5 and XA-6 keep that script byte-for-byte. The version in **About** describes the served file, not what a particular browser has installed.

## 简体中文

[首页](../README.zh-CN.md)

```text
拾存
├─ 历史网站发行   v1.0.12 → v1.0.13 → v1.0.14
└─ 重建源码线     XA-1 → XA-2 → XA-3 → XA-4 → XA-5 → XA-6 预览
   └─ ScriptCat 脚本   1.5.0（独立版本，XA-5 和 XA-6 未修改）
```

上面的网站发行是另一条线上的历史 Git 标签。XA 编号描述重建源码线的改进，不是网站发行标签。XA-6 是预览，不表示有新的网站标签、新的 ScriptCat 发行或已发布的镜像。

| 阶段 | 变化 | 历史依据 |
| --- | --- | --- |
| XA-1 | 已开始的自动批次让出队列后，可在下一个允许的时间窗续跑，不会与从未启动的工作一起重新分散排期。重新提交已归档帖子时，队列也会给出明确反馈。 | `ab8b6fb` 与 `1e50d67` |
| XA-2 | 临时快照清理失败不再掩盖已经观测到的上游限流或认证失败，保留共享冷却与恢复处理。从查看器或详情页返回时也会恢复浏览上下文。 | `7fd202b` 与 `5b1f978` |
| XA-3 | 任务查询会标明是否有活动任务阻挡重试，重试入口检查同一条件，避免重复工作。资料库巡检只读报告索引及媒体问题，不执行修复。 | `a1ce548` 与 `ef1d768` |
| XA-4 | **设置 → 关于**区分网站构建版本与该站提供的 ScriptCat 文件版本。没有标注版本的源码构建不会冒用发行版本号。 | `4ea5012` |
| XA-5 预览 | SwiftUI 风格网页预览、桌面浅色资料库和移动端深色设置页截图，以及语义相同的英文和简体中文首页。 | [桌面资料库](screenshots/xa5-desktop-library.png) · [移动端设置](screenshots/xa5-mobile-settings.png) · [英文首页](../README.md) · [中文首页](../README.zh-CN.md) |
| XA-6 预览 | 手机四个一级目的地、即时更新的底部筛选面板和非弹窗搜索页，桌面顶部工具合为单行。设置继续区分网站与 ScriptCat 版本。 | [手机阅读流](screenshots/xa6-mobile-feed.png) · [筛选面板](screenshots/xa6-mobile-filters.png) · [关于](screenshots/xa6-mobile-about.png) · [桌面](screenshots/xa6-desktop.png) |

构建与打包流程定义了 Linux amd64/arm64 容器镜像，并在发行附件中提供 `IMAGE.txt` 和 `SHA256SUMS.txt`。可用它们核验你有权访问的发行版，不代表镜像可以匿名拉取。

配套脚本独立编号。重建源码线包含 `a455609` 上的 `scriptcat-v1.5.0` 标签。XA-5 和 XA-6 保持脚本字节不变。**关于**页显示的是该站提供的脚本版本，不是某个浏览器已安装的版本。
