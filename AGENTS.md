# RedNote Steward

小红书本地发布与账号运营管家（`opl.package.v2`，`identity.id=rednote-steward`），提供共享 CLI 与 stdio MCP 服务。

## 核心边界与安全底线
- **本地编辑自由**：允许用户在 `ingest` 后继续微调本地文案、图片或封面，`verifyFrozenPackage` 与血缘检查实时读取最新文件而非抛错阻断。
- **可恢复队列**：处于 `needs_review` 的任务支持人工直接重试（`approve`）或取消（`cancel`）并自动释放已退出的旧写入租约。
- **macOS 免解锁防遮挡常态运行（`>= 0.2.18`）**：内置 `adapters/opencli/xiaohongshu/lockfree.mjs`（`visibilityState`/`hasFocus` 归一化、24ms 自愈 `requestAnimationFrame` 看门狗、原生遮挡态零时长弹窗过渡 CSS 与 `32×32 Page.captureScreenshot` C++ 合成器 `BeginMainFrame` 帧泵）。配合外层 `caffeinate -dimsu` 与 `XHS_OPS_WINDOW=foreground`，在 macOS 物理锁屏（`CGSSessionScreenIsLocked = true`）或窗口遮挡下可直接完成首发、原帖替换、Mojito Canvas 定制封面确认及创作者后台回读，严禁把“物理解锁屏幕”作为前置阻塞。
- **高吞吐单会话闭环与多号隔离并发（`>= 0.4.0`）**：
  - **单会话编辑与回读直通**：`verifiedIdentity` 默认启用 `15 分钟` 内存 + `0o600` 本地身份缓存（遇登录失效即时驱逐）；`edit-note` 在首开编辑器校验目标类型通过后流式上报 `baselineNote`，并在同会话末尾直接产出 `observedNote` 供控制器落库比对，省去前置与后置重复 `steward-read-note` 子进程开页（单篇立省 4 次页面加载并降低后台请求频次）。
  - **上传转码与文案并行 + 图文批量并发直传**：视频首发与换源在文件挂载触发后台 CDN 上传的同时并行填写标题、正文与原生话题；图文换源在实时 CDP 会话下采用 `512 KB` 分块与单次多文件 `DataTransfer` 并发直传，并直接调用 `.close-btn.click()` 微步清理旧图。
  - **多账号隔离浏览器并行**：不同账号通过独立 Chrome `--user-data-dir` 实例（左右并排不最小化）与按账号独立写租约（`acquireAccountWrite`）实现跨账号并行发布与换源；单账号连续写提交建议保持 `45–55 秒/篇` 的平台风控安全甜点。
- **验证入口**：修改后依次运行 `npm run manifest`、`npm test`、`npm run check:manifest` 与 `npm run check:package`。
- **v0.5.0 全栈自治编排、双表层合规与专辑评论原生闭环**：
  - **发布前静态合规门禁**：`xhs-ops preflight` 与 `ingest --compliance general|medical-science` 在零浏览器开销下拦截裸露 Markdown 语法残留、字段越界及正文/字幕双表层高危词（支持临床否定辟谣白名单）；`post.json` 原生支持 `requiredTopics`/`optionalTopics` 主副话题分级与 `"board"` / `"collection"` 发布后自动归入专辑及主页合集。
  - **多号并排整备、并发调度与队列自愈**：`browser-profiles ensure` 整备左右无重叠独立 Chrome 实例并检测扩展 `8192` 待开启开关；`account auto-bind` 按平台稳定 UID 自动配对 Profile；`run-parallel` 支持跨账号真正并发、单号 `45–55s` 节拍保护、两阶段封面自动续修、`media_kind_mismatch` 形态错配快败解锁及单帖连续失败熔断隔离；`heal [--reconcile-quota]` 自动回收崩溃进程遗留的写前僵尸锁与经核验未成帖的 `-14000` 配额阻塞。
  - **主页创作者合集（`collections`）、收藏专辑（`boards`）与防串楼评论（`comments`）**：内置 `steward-collections`（个人主页顶部创作者合集列表、旧合集 1:1 原地改名升级、新建合集、批量移出/归集、排序及零笔记空旧合集安全清理，严格校验标题 `<= 20` 字与简介 `<= 50` 字）、`steward-boards`（`收藏 -> 专辑` 列表、幂等建表/私密化、抗风控节流归档、置顶重排）与 `steward-comments`（通知拉取、现场线程展开核验、回复框引用摘要双因子防串楼核对 + 发送后 DOM 实测回读）。
- **养号、节奏控制与风控治理一等核心能力（`src/lib/governance.mjs`）**：
  - **四套内置治理预设**：`new_account_warmup`（`D1-D7` 静默 → `D8-D14: 1/日` → `D15-D21: 2/日` → `D22+: <=3/日`）、`steady_healthy`（每日 `<=3` 篇、白天 `08:00–22:00 CST`、间隔 `>=4h`、编辑 `<=5/日` 且间隔 `>=30m`、同系列单日 `<=1`、跨系列间隔 `>=5`、姊妹系列 `30` 天冷静期）、`post_warning_cooldown`（默认 `7` 天冻结高敏写入，可放行指定收口动作，解冻后 `1→2→<=3/日` 恢复）与 `unrestricted`。
  - **统一预检与双轨生效**：`xhs-ops governance presets|show|set|cooldown|audit` 及 5 个 MCP 工具共用 SQLite `account_policies.governance`；`controller.execute` 与 `daemon.mjs` 均执行同一套预检（含流量骤降自动熔断 `median_views_24h <= 20` / `exposure_wow_pct <= -35%` 与警告后禁批量删帖/刷申诉纪律），详见 `docs/account-governance.md`。

