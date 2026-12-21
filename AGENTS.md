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
