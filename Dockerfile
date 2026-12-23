FROM node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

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
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY src ./src
COPY adapters ./adapters
COPY skills ./skills
COPY scripts ./scripts
COPY examples ./examples
COPY compliance_packs ./compliance_packs
COPY opl-package.json release-manifest.json release-automation.json LICENSE NOTICE README.md README.en.md ./
COPY deploy/container-entrypoint.sh /usr/local/bin/rednote-entrypoint.sh

RUN npm link \
  && chmod +x /usr/local/bin/rednote-entrypoint.sh \
  && mkdir -p /var/lib/rednote-steward/chrome-profiles

ENV DISPLAY=:99 \
    XHS_OPS_STATE_ROOT=/var/lib/rednote-steward \
    XHS_OPS_CHROME_PROFILES_ROOT=/var/lib/rednote-steward/chrome-profiles \
    XHS_OPS_CHROME_BIN=/usr/bin/chromium \
    XHS_OPS_CHROME_NO_SANDBOX=1 \
    REDNOTE_NODE_MODE=idle \
    NOVNC_PORT=6080

EXPOSE 6080

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/rednote-entrypoint.sh"]
