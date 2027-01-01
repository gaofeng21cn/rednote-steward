# 零安装、零抢焦点发布节点容器（noVNC + 离线 OpenCLI 扩展）

本镜像将 `Node 24`、`xhs-ops`、`OpenCLI`（含构建期 SHA-256 校验的离线 Browser Bridge 扩展）、`Chromium`、`Xvfb`、`fluxbox` 与可按需启停的低开销 `x11vnc + noVNC` 打包在同一容器内。宿主机只需安装 Docker / OrbStack 即可运行，浏览器全程在容器虚拟屏内运行，绝不抢占桌面焦点。

> **风控红线**：平台对机房 IP 极度敏感。若部署到云端 VM（如 GCP），必须通过 `XHS_OPS_CHROME_PROXY` 经由家庭住宅宽带出口（如 Tailscale exit/SOCKS5 代理）出网，禁止以数据中心 IP 直连发布。

## 核心设计（可跨机迁移凭证）

- **镜像与凭证彻底解耦**：状态、账号绑定、SQLite WAL 数据库、Outbox、Owner 注册表与 Chromium Profile 统一持久化于 `/var/lib/rednote-steward`（`XHS_OPS_HOME`、`XHS_OPS_OWNER_HOME`、`OPL_OUTBOX_DB` 均显式指向该目录）。
- **Linux 跨机可解密 Cookie**：Linux 容器默认锁定 `--password-store=basic`，排除桌面密钥环差异；同架构 Linux 宿主机间迁移 `/var/lib/rednote-steward` 即可复原登录态，无需重新扫码。
- **启动自动清残锁**：入口脚本在拉起 Chromium 前自动清理迁移或崩溃遗留的 `SingletonLock` / `SingletonSocket` / `SingletonCookie`。
- **noVNC 按需开关省 CPU**：`REDNOTE_NOVNC_MODE=auto` 时，`idle` 模式自动开启 noVNC 便于扫码，`daemon` / `dry-run` 模式默认关闭以降低后台开销；随时可通过 `docker exec <container> rednote-novnc start|stop|status` 切换。

## 快速启动

```bash
# 1. 构建镜像（或使用 docker compose -f deploy/docker-compose.publish-node.yml up -d --build）
docker build -t rednote-steward:local .

# 2. 启动扫码登录模式（仅绑定本机 loopback，自动开启 noVNC）
docker run -d --name rednote-node --shm-size=2g \
  -p 127.0.0.1:6080:6080 \
  -v rednote-steward-state:/var/lib/rednote-steward \
  -e REDNOTE_NODE_MODE=idle \
  -e XHS_OPS_AUTO_LAUNCH_SLOTS=medical \
  rednote-steward:local
```

打开 `http://127.0.0.1:6080/vnc.html` 完成一次扫码登录后，将 `REDNOTE_NODE_MODE=daemon` 并填入 `OPL_STATE_API_URL`、`OPL_ARTIFACT_GATEWAY_URL`（若与 Hub 同端口直接填同一 URL 可免除 `:18926` 探针等待）与 `OPL_STATE_BEARER_TOKEN` 即可自动连接 `opl-matrix-hub`。
