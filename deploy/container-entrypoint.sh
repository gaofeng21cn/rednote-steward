#!/usr/bin/env bash
set -euo pipefail

DISPLAY_NUM="${DISPLAY:-:99}"
GEOMETRY="${SCREEN_GEOMETRY:-1600x960x24}"
NOVNC_LISTEN="${NOVNC_PORT:-6080}"
MODE="${REDNOTE_NODE_MODE:-idle}"
PROVIDER="${REDNOTE_PROVIDER:-matrix-http}"
NOVNC_MODE="${REDNOTE_NOVNC_MODE:-auto}"

STATE_ROOT="${XHS_OPS_HOME:-/var/lib/rednote-steward}"
PROFILES_ROOT="${XHS_OPS_CHROME_PROFILES_ROOT:-${STATE_ROOT}/chrome-profiles}"
OWNER_ROOT="${XHS_OPS_OWNER_HOME:-${STATE_ROOT}/owners}"
OPL_STATE="${OPL_STATE_DIR:-${STATE_ROOT}/autocast-state}"
RUNTIME_DIR="${OPL_PUB03_RUNTIME_ROOT:-${STATE_ROOT}/runtime}"
STAGE_DIR="${OPL_PUBLISH_STAGE_ROOT:-/tmp/opl-publish-stage}"

export XHS_OPS_HOME="${STATE_ROOT}"
export XHS_OPS_STATE_ROOT="${STATE_ROOT}"
export XHS_OPS_OWNER_HOME="${OWNER_ROOT}"
export XHS_OPS_CHROME_PROFILES_ROOT="${PROFILES_ROOT}"
export OPL_OUTBOX_DB="${OPL_OUTBOX_DB:-${STATE_ROOT}/state_outbox.sqlite}"
export OPL_STATE_DIR="${OPL_STATE}"
export OPL_PUB03_RUNTIME_ROOT="${RUNTIME_DIR}"
export OPL_PUBLISH_STAGE_ROOT="${STAGE_DIR}"

mkdir -p "${STATE_ROOT}" "${PROFILES_ROOT}" "${OWNER_ROOT}" "${OPL_STATE}" "${RUNTIME_DIR}" "${STAGE_DIR}"

# Clear stale Chromium Singleton locks left behind by crashes or cross-host migration.
if [[ -d "${PROFILES_ROOT}" ]]; then
  for prof_dir in "${PROFILES_ROOT}"/*; do
    [[ -d "${prof_dir}" ]] || continue
    rm -f "${prof_dir}/SingletonLock" "${prof_dir}/SingletonSocket" "${prof_dir}/SingletonCookie"
  done
fi

# Clean stale Xvfb lock for this display if restarting in the same container.
DISP_ID="${DISPLAY_NUM#:}"
rm -f "/tmp/.X${DISP_ID}-lock" "/tmp/.X11-unix/X${DISP_ID}"

Xvfb "${DISPLAY_NUM}" -screen 0 "${GEOMETRY}" -ac -nolisten tcp >/tmp/xvfb.log 2>&1 &
XVFB_PID=$!

for _ in $(seq 1 50); do
  if [[ -S "/tmp/.X11-unix/X${DISP_ID}" ]]; then
    break
  fi
  sleep 0.1
done

fluxbox >/tmp/fluxbox.log 2>&1 &
FLUX_PID=$!

should_start_novnc=0
case "${NOVNC_MODE}" in
  on|true|1) should_start_novnc=1 ;;
  off|false|0) should_start_novnc=0 ;;
  auto|*)
    if [[ "${MODE}" == "idle" ]]; then
      should_start_novnc=1
    fi
    ;;
esac

if [[ "${should_start_novnc}" -eq 1 ]]; then
  /usr/local/bin/rednote-novnc start || echo "[rednote-node] warning: noVNC failed to start" >&2
fi

cleanup() {
  /usr/local/bin/rednote-novnc stop >/dev/null 2>&1 || true
  kill "${FLUX_PID}" "${XVFB_PID}" 2>/dev/null || true
}
trap cleanup TERM INT EXIT

# Pre-start OpenCLI daemon so extension bridge attaches immediately.
xhs-ops opencli daemon restart >/tmp/opencli-daemon.log 2>&1 || true
for _ in $(seq 1 30); do
  http_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:19825/status || echo 000)"
  if [[ "${http_code}" =~ ^(200|401|403)$ ]]; then
    break
  fi
  sleep 0.1
done

if [[ -n "${XHS_OPS_AUTO_LAUNCH_SLOTS:-}" ]]; then
  NO_TABS_FLAG=()
  if [[ "${XHS_OPS_NO_CREATOR_TABS:-0}" == "1" ]]; then
    NO_TABS_FLAG=(--no-creator-tabs)
  fi
  xhs-ops browser-profiles ensure --accounts "${XHS_OPS_AUTO_LAUNCH_SLOTS}" --open ${NO_TABS_FLAG[@]+"${NO_TABS_FLAG[@]}"} || true
fi

case "${MODE}" in
  daemon)
    echo "[rednote-node] starting xhs-ops daemon (provider=${PROVIDER}, novnc=${should_start_novnc})" >&2
    exec xhs-ops daemon --provider "${PROVIDER}" --open-profiles "$@"
    ;;
  dry-run)
    echo "[rednote-node] running xhs-ops daemon --dry-run --once (provider=${PROVIDER})" >&2
    exec xhs-ops daemon --provider "${PROVIDER}" --dry-run --once "$@"
    ;;
  shadow-reconcile)
    echo "[rednote-node] running xhs-ops daemon --shadow-reconcile (provider=${PROVIDER})" >&2
    exec xhs-ops daemon --provider "${PROVIDER}" --shadow-reconcile "$@"
    ;;
  idle)
    echo "[rednote-node] ready in idle mode (novnc=${should_start_novnc}, port=${NOVNC_LISTEN}; use rednote-novnc start|stop)" >&2
    while true; do
      sleep 3600 &
      wait $! || break
    done
    ;;
  *)
    echo "[rednote-node] unsupported REDNOTE_NODE_MODE=${MODE}" >&2
    exit 2
    ;;
esac
