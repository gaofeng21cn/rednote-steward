# RedNote Steward

小红书本地发布与账号运营管家（`opl.package.v2`，`identity.id=rednote-steward`），提供共享 CLI 与 stdio MCP 服务。

## 核心边界与安全底线
- **本地编辑自由**：允许用户在 `ingest` 后继续微调本地文案、图片或封面，`verifyFrozenPackage` 与血缘检查实时读取最新文件而非抛错阻断。
- **可恢复队列**：处于 `needs_review` 的任务支持人工直接重试（`approve`）或取消（`cancel`）并自动释放已退出的旧写入租约。
- **macOS 免解锁防遮挡常态运行（`>= 0.2.18`）**：内置 `adapters/opencli/xiaohongshu/lockfree.mjs`（`visibilityState`/`hasFocus` 归一化、24ms 自愈 `requestAnimationFrame` 看门狗、原生遮挡态零时长弹窗过渡 CSS 与 `32×32 Page.captureScreenshot` C++ 合成器 `BeginMainFrame` 帧泵）。配合外层 `caffeinate -dimsu` 与 `XHS_OPS_WINDOW=foreground`，在 macOS 物理锁屏（`CGSSessionScreenIsLocked = true`）或窗口遮挡下可直接完成首发、原帖替换、Mojito Canvas 定制封面确认及创作者后台回读，严禁把“物理解锁屏幕”作为前置阻塞。
- **验证入口**：运行 `npm test` 与 `npm run check:package`。
