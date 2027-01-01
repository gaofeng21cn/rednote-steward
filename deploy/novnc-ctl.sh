#!/usr/bin/env bash
set -euo pipefail

DISPLAY_NUM="${DISPLAY:-:99}"
VNC_PORT="${VNC_PORT:-5900}"
NOVNC_LISTEN="${NOVNC_PORT:-6080}"
PID_DIR="/tmp/rednote-novnc"
X11VNC_PID_FILE="${PID_DIR}/x11vnc.pid"
WS_PID_FILE="${PID_DIR}/websockify.pid"

mkdir -p "${PID_DIR}"

pid_alive() {
  local pf="$1"
  [[ -f "${pf}" ]] && kill -0 "$(cat "${pf}")" 2>/dev/null
}

start_novnc() {
  if pid_alive "${X11VNC_PID_FILE}" && pid_alive "${WS_PID_FILE}"; then
    echo "[rednote-novnc] already running on port ${NOVNC_LISTEN}" >&2
    return 0
  fi
  stop_novnc >/dev/null 2>&1 || true

  local vnc_args=(
    -display "${DISPLAY_NUM}"
    -forever -shared
    -listen 127.0.0.1
    -rfbport "${VNC_PORT}"
    -noxdamage
    -ncache 0
    -wait 80
    -defer 80
    -quiet
  )
  if [[ -n "${NOVNC_PASSWORD:-}" ]]; then
    vnc_args+=(-passwd "${NOVNC_PASSWORD}")
  else
    vnc_args+=(-nopw)
  fi

  nohup x11vnc "${vnc_args[@]}" >/tmp/x11vnc.log 2>&1 &
  echo "$!" > "${X11VNC_PID_FILE}"

  nohup websockify --web=/usr/share/novnc "${NOVNC_LISTEN}" "127.0.0.1:${VNC_PORT}" >/tmp/websockify.log 2>&1 &
  echo "$!" > "${WS_PID_FILE}"

  for _ in $(seq 1 30); do
    if pid_alive "${X11VNC_PID_FILE}" && pid_alive "${WS_PID_FILE}" && curl -sf "http://127.0.0.1:${NOVNC_LISTEN}/vnc.html" >/dev/null 2>&1; then
      echo "[rednote-novnc] started on port ${NOVNC_LISTEN}" >&2
      return 0
    fi
    sleep 0.1
  done
  echo "[rednote-novnc] failed to confirm readiness on port ${NOVNC_LISTEN}" >&2
  return 1
}

stop_novnc() {
  local pf pid
  for pf in "${WS_PID_FILE}" "${X11VNC_PID_FILE}"; do
    if [[ -f "${pf}" ]]; then
      pid="$(cat "${pf}" 2>/dev/null || true)"
      if [[ -n "${pid}" ]]; then
        kill "${pid}" 2>/dev/null || true
      fi
      rm -f "${pf}"
    fi
  done
  echo "[rednote-novnc] stopped" >&2
}

status_novnc() {
  local vnc_ok=0 ws_ok=0
  pid_alive "${X11VNC_PID_FILE}" && vnc_ok=1
  pid_alive "${WS_PID_FILE}" && ws_ok=1
  printf '{"x11vnc":%s,"websockify":%s,"port":%s}\n' \
    "$([[ ${vnc_ok} -eq 1 ]] && echo true || echo false)" \
    "$([[ ${ws_ok} -eq 1 ]] && echo true || echo false)" \
    "${NOVNC_LISTEN}"
  [[ ${vnc_ok} -eq 1 && ${ws_ok} -eq 1 ]]
}

case "${1:-status}" in
  start) start_novnc ;;
  stop) stop_novnc ;;
  status) status_novnc ;;
  *)
    echo "Usage: rednote-novnc {start|stop|status}" >&2
    exit 2
    ;;
esac
