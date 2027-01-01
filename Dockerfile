FROM node:24-bookworm-slim

ARG OPENCLI_EXT_URL="https://github.com/jackwener/OpenCLI/releases/download/v2.0.2/opencli-extension-v1.0.26.zip"
ARG OPENCLI_EXT_SHA256="2b2eff46fe4a21a0b02516e743005066e6317b48f15455c1c7b07f69ad7af211"

ENV DEBIAN_FRONTEND=noninteractive \
    LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    LANGUAGE=zh_CN:zh \
    TZ=Asia/Shanghai

RUN apt-get update && apt-get install -y --no-install-recommends \
      chromium \
      xvfb \
      fluxbox \
      x11vnc \
      novnc \
      websockify \
      fonts-noto-cjk \
      ca-certificates \
      procps \
      tini \
      curl \
      unzip \
      tzdata \
  && ln -snf "/usr/share/zoneinfo/${TZ}" /etc/localtime \
  && echo "${TZ}" > /etc/timezone \
  && mkdir -p /tmp/opencli-ext-dl /opt/opencli-extension \
  && curl -fsSL "${OPENCLI_EXT_URL}" -o /tmp/opencli-ext-dl/ext.zip \
  && echo "${OPENCLI_EXT_SHA256}  /tmp/opencli-ext-dl/ext.zip" | sha256sum -c - \
  && unzip -q /tmp/opencli-ext-dl/ext.zip -d /tmp/opencli-ext-dl/unpacked \
  && MANIFEST_PATH="$(find /tmp/opencli-ext-dl/unpacked -maxdepth 3 -name manifest.json | head -n 1)" \
  && test -n "${MANIFEST_PATH}" \
  && cp -r "$(dirname "${MANIFEST_PATH}")/." /opt/opencli-extension/ \
  && chmod -R a+rX /opt/opencli-extension \
  && rm -rf /tmp/opencli-ext-dl /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY adapters ./adapters
COPY skills ./skills
COPY scripts ./scripts
COPY examples ./examples
COPY compliance_packs ./compliance_packs
COPY assets/topic-domains.v1.json ./assets/topic-domains.v1.json
COPY opl-package.json release-manifest.json release-automation.json LICENSE NOTICE README.md README.en.md ./
COPY deploy/novnc-ctl.sh /usr/local/bin/rednote-novnc
COPY deploy/container-entrypoint.sh /usr/local/bin/rednote-entrypoint.sh

RUN npm link \
  && chmod +x /usr/local/bin/rednote-novnc /usr/local/bin/rednote-entrypoint.sh \
  && mkdir -p /var/lib/rednote-steward/chrome-profiles \
              /var/lib/rednote-steward/owners \
              /var/lib/rednote-steward/autocast-state \
              /var/lib/rednote-steward/runtime \
              /tmp/opl-publish-stage

ENV DISPLAY=:99 \
    SCREEN_GEOMETRY=2280x960x24 \
    XHS_OPS_HOME=/var/lib/rednote-steward \
    XHS_OPS_STATE_ROOT=/var/lib/rednote-steward \
    XHS_OPS_OWNER_HOME=/var/lib/rednote-steward/owners \
    XHS_OPS_CHROME_PROFILES_ROOT=/var/lib/rednote-steward/chrome-profiles \
    OPL_OUTBOX_DB=/var/lib/rednote-steward/state_outbox.sqlite \
    OPL_STATE_DIR=/var/lib/rednote-steward/autocast-state \
    OPL_PUB03_RUNTIME_ROOT=/var/lib/rednote-steward/runtime \
    OPL_PUBLISH_STAGE_ROOT=/tmp/opl-publish-stage \
    XHS_OPS_CHROME_BIN=/usr/lib/chromium/chromium \
    XHS_OPS_CHROME_EXTENSION_DIR=/opt/opencli-extension \
    XHS_OPS_CHROME_NO_SANDBOX=1 \
    XHS_OPS_CHROME_USE_SHM=1 \
    XHS_OPS_CHROME_CONTAINER_TUNING=1 \
    XHS_OPS_CHROME_GL_MODE=swiftshader \
    XHS_OPS_CHROME_DISABLE_GPU=0 \
    XHS_OPS_CHROME_LANG=zh-CN \
    XHS_OPS_CHROME_MAX_RSS_MB=950 \
    XHS_OPS_CHROME_MAX_EXECS_BEFORE_RECYCLE=40 \
    XHS_OPS_WARM_OPENCLI=1 \
    XHS_OPS_FAILURE_SCREENSHOT=1 \
    XHS_OPS_CHROME_PASSWORD_STORE=basic \
    OPENCLI_BROWSER_COMMAND_TIMEOUT=240 \
    XHS_OPS_COVER_TIMEOUT=180 \
    XHS_OPS_IDENTITY_TTL_SEC=900 \
    XHS_OPS_INLINE_EDIT_BASELINE=1 \
    XHS_OPS_FAST_COVER_VERIFY=1 \
    REDNOTE_NODE_MODE=idle \
    REDNOTE_PROVIDER=matrix-http \
    REDNOTE_NOVNC_MODE=auto \
    NOVNC_PORT=6080

EXPOSE 6080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD sh -c 'test -S "/tmp/.X11-unix/X${DISPLAY#:}" && code="$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:19825/status)" && echo "$code" | grep -qE "^(200|401|403)$"'

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/rednote-entrypoint.sh"]
