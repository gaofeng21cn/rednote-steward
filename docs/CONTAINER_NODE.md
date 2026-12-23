# 零安装、零抢焦点发布节点容器（noVNC）

本镜像将 `Node 24`、`xhs-ops`、`OpenCLI`、`Chromium`、`Xvfb`、`x11vnc` 与 `noVNC` 打包在同一容器内，宿主机只需安装 Docker 即可运行，且浏览器全程在容器虚拟屏内运行，绝不抢占日常桌面焦点。

> **风控红线**：本发布容器必须运行在**本机、家用 NAS 或其他住宅宽带环境**中，**禁止部署到 Google Cloud Run / 云机房 IP**，以免触发平台滑块验证、频繁掉线或账号风控。

## 快速启动

```bash
# 1. 构建镜像（或使用 docker compose -f deploy/docker-compose.publish-node.yml up -d --build）
docker build -t rednote-steward:local .

# 2. 启动扫码登录模式（仅绑定本机 loopback）
docker run -d --name rednote-node --shm-size=2g \
  -p 127.0.0.1:6080:6080 \
  -v rednote-steward-state:/var/lib/rednote-steward \
  -e REDNOTE_NODE_MODE=idle \
  rednote-steward:local
```

打开 `http://127.0.0.1:6080/vnc.html` 完成一次小红书扫码登录并启用 Browser Bridge 扩展，之后即可将 `REDNOTE_NODE_MODE=daemon` 并填入 `OPL_STATE_API_URL` 与 `OPL_STATE_BEARER_TOKEN` 自动连接本地或云端（如 Cloud Run）的 `opl-matrix-hub` 执行任务。
