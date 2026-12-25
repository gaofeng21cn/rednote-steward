#!/usr/bin/env bash
# Idempotent Publisher Node Bootstrap & LaunchAgent Installer for RedNote Steward (SSOT Rev 1.3 M-WP4).
# Zero hardcoded LAN IPs, hostnames, or SMB mount paths; targets are supplied via CLI flags or environment.
set -euo pipefail

TARGET_HOST="${OPL_PUBLISHER_SSH_TARGET:-}"
PROVIDER="matrix-http"
SHADOW_FLAG=""
ACCOUNTS_SLOTS="${OPL_PUBLISHER_SLOTS:-anthropologist,medical,clinician}"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --host) TARGET_HOST="$2"; shift 2 ;;
    --provider) PROVIDER="$2"; shift 2 ;;
    --shadow-reconcile) SHADOW_FLAG="--shadow-reconcile"; shift ;;
    --slots) ACCOUNTS_SLOTS="$2"; shift 2 ;;
    --help|-h)
      printf '%s\n' "Usage: bootstrap_publisher_node.sh --host <ssh_alias> [--provider matrix-http|local-queue] [--shadow-reconcile] [--slots a,b,c]"
      exit 0 ;;
    *)
      printf 'Unknown option: %s\n' "$1" >&2
      exit 2 ;;
  esac
done

if [ -z "$TARGET_HOST" ]; then
  printf 'ERROR: --host <ssh_alias> (or OPL_PUBLISHER_SSH_TARGET) is required.\n' >&2
  exit 2
fi

echo "=== [1/4] Verifying SSH reachability for publisher target (${TARGET_HOST}) ==="
ssh -o BatchMode=yes -o ConnectTimeout=6 "${TARGET_HOST}" "true"

echo "=== [2/4] Provisioning isolated Chrome profiles & runtime directories ==="
ssh -o BatchMode=yes "${TARGET_HOST}" "ACCOUNTS_SLOTS='${ACCOUNTS_SLOTS}' bash -s" << 'REMOTE'
set -euo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
PROFILES_ROOT="${OPL_CHROME_PROFILES_ROOT:-$HOME/.local/share/opl-chrome-profiles}"
IFS=',' read -r -a SLOTS <<< "${ACCOUNTS_SLOTS}"
for s in "${SLOTS[@]}"; do
  [ -n "$s" ] && mkdir -p "${PROFILES_ROOT}/${s}"
done
mkdir -p "$HOME/xhs-ops-runtime/runs" "$HOME/.local/share/rednote-steward" "$HOME/.local/share/opl-publisher" "$HOME/Library/LaunchAgents"
xhs-ops installation status --json
REMOTE

echo "=== [3/4] Running single-cycle verification ==="
ssh -o BatchMode=yes "${TARGET_HOST}" "PROVIDER='${PROVIDER}' SHADOW_FLAG='${SHADOW_FLAG}' bash -s" << 'REMOTE'
set -euo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
xhs-ops daemon --provider "${PROVIDER}" --once ${SHADOW_FLAG}
REMOTE

echo "=== [4/4] Installing LaunchAgent ==="
LABEL="dev.one-person-lab.pub03-dispatch"
if [ -n "${SHADOW_FLAG}" ]; then
  LABEL="dev.one-person-lab.rednote-steward-shadow"
fi

ssh -o BatchMode=yes "${TARGET_HOST}" "LABEL='${LABEL}' PROVIDER='${PROVIDER}' SHADOW_FLAG='${SHADOW_FLAG}' bash -s" << 'REMOTE'
set -euo pipefail
PLIST="$HOME/Library/LaunchAgents/${LABEL}.plist"
XHS_BIN="$HOME/.local/bin/xhs-ops"
EXTRA_ARG=""
if [ -n "${SHADOW_FLAG}" ]; then
  EXTRA_ARG="<string>--shadow-reconcile</string>"
else
  EXTRA_ARG="<string>--open-profiles</string>"
fi
cat > "$PLIST" << EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "Apple-PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-dimsu</string>
    <string>${XHS_BIN}</string>
    <string>daemon</string>
    <string>--provider</string>
    <string>${PROVIDER}</string>
    ${EXTRA_ARG}
  </array>
  <key>WorkingDirectory</key>
  <string>${HOME}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:${HOME}/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>XHS_OPS_HOME</key>
    <string>${HOME}/.local/share/rednote-steward</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>15</integer>
  <key>StandardOutPath</key>
  <string>${HOME}/xhs-ops-runtime/${LABEL}.stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${HOME}/xhs-ops-runtime/${LABEL}.stderr.log</string>
</dict>
</plist>
EOF
UID_NUM="$(id -u)"
launchctl bootout "gui/${UID_NUM}" "$PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/${UID_NUM}" "$PLIST"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"
sleep 2
launchctl list | grep "${LABEL}"
REMOTE
