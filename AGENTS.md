# RedNote Steward

小红书本地发布与账号运营管家（`opl.package.v2`，`identity.id=rednote-steward`），提供共享 CLI 与 stdio MCP 服务。

## 核心边界与安全底线
- **本地编辑自由**：允许用户在 `ingest` 后继续微调本地文案、图片或封面，`verifyFrozenPackage` 与血缘检查实时读取最新文件而非抛错阻断。
- **可恢复队列**：处于 `needs_review` 的任务支持人工直接重试（`approve`）或取消（`cancel`）并自动释放已退出的旧写入租约。
- **验证入口**：运行 `npm test` 与 `npm run check:package`。
