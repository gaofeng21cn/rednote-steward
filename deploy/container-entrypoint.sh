#!/usr/bin/env bash
set -euo pipefail

DISPLAY_NUM="${DISPLAY:-:99}"
GEOMETRY="${SCREEN_GEOMETRY:-1600x960x24}"
VNC_PORT="5900"
NOVNC_LISTEN="${NOVNC_PORT:-6080}"
MODE="${REDNOTE_NODE_MODE:-idle}"

mkdir -p "${XHS_OPS_STATE_ROOT:-/var/lib/rednote-steward}" \
         "${XHS_OPS_CHROME_PROFILES_ROOT:-/var/lib/rednote-steward/chrome-profiles}"

Xvfb "${DISPLAY_NUM}" -screen 0 "${GEOMETRY}" -ac >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

for _ in $(seq 1 40); do
  if [[ -S "/tmp/.X11-unix/X${DISPLAY_NUM#:}" ]]; then
    break
  fi
  sleep 0.1
done

fluxbox >/tmp/fluxbox.log 2>&1 &
FLUX_PID=$!

VNC_ARGS=(-display "${DISPLAY_NUM}" -forever -shared -listen 127.0.0.1 -rfbport "${VNC_PORT}")
if [[ -n "${NOVNC_PASSWORD:-}" ]]; then
  VNC_ARGS+=(-passwd "${NOVNC_PASSWORD}")
else
  VNC_ARGS+=(-nopw)
fi
x11vnc "${VNC_ARGS[@]}" >/tmp/x11vnc.log 2>&1 &
VNC_PID=$!

websockify --web=/usr/share/novnc "${NOVNC_LISTEN}" "127.0.0.1:${VNC_PORT}" >/tmp/websockify.log 2>&1 &
WS_PID=$!

cleanup() {
  kill "${WS_PID}" "${VNC_PID}" "${FLUX_PID}" "${XVFB_PID}" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

if [[ -n "${XHS_OPS_AUTO_LAUNCH_SLOTS:-}" ]]; then
  xhs-ops browser-profiles ensure --slots "${XHS_OPS_AUTO_LAUNCH_SLOTS}" --open || true
fi

if [[ "${MODE}" == "daemon" ]]; then
  echo "[rednote-node] starting xhs-ops daemon (noVNC on port ${NOVNC_LISTEN})" >&2
  exec xhs-ops daemon "$@"
fi

echo "[rednote-node] noVNC ready on port ${NOVNC_LISTEN}; open /vnc.html to scan QR and bind account" >&2
while true; do
  sleep 3600 &
  wait $! || break
done
