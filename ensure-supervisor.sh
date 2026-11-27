#!/bin/bash
# Start supervise-edge.sh if it is not already running; otherwise leave it.
# Also verify board, autobet, and that tailscaled is running. This script does
# NOT restart a live tailscaled on Self.Online=false or a single failed
# /api/health probe — supervise-edge.sh owns the 3x60s probe counter and
# process-dead restarts. If serve mapping is missing while tailscaled is
# running, re-apply `tailscale serve --bg` without restarting tailscaled.
# Never write supervise-restarts.log.
# Relies on flock at /workspace/nfl-live/supervise-edge.lock so a second
# launch can never create two supervisors (the second exits immediately).
set -u
ROOT=/workspace/nfl-live
SCRIPT="$ROOT/supervise-edge.sh"
PIDFILE="$ROOT/supervise-edge.pid"
NOHUP_LOG="$ROOT/supervise.nohup.log"
SERVER_PIDFILE="$ROOT/server.pid"
AUTOBET_PIDFILE="$ROOT/autobet.pid"
TS_DIR="$ROOT/tailscale"
TS_CLI="$TS_DIR/bin/tailscale"
TS_SOCK="$TS_DIR/tailscaled.sock"
TS_PIDFILE="$TS_DIR/tailscaled.pid"
KEEPALIVE="$ROOT/keepalive-5m.sh"
KEEPALIVE_PIDFILE="$ROOT/keepalive-5m.pid"
KEEPALIVE_LOG="$ROOT/keepalive-5m.log"
ENSURE_LOCK="$ROOT/ensure-supervisor.runlock"

# One health-check at a time (the 5-min loop, an hourly routine, and a
# manual run must not race). This lock is only for ensure-supervisor itself;
# it must not bounce tailscaled.
exec 7>"$ENSURE_LOCK"
if ! flock -n 7; then
  echo "ensure-supervisor already in progress"
  exit 0
fi
# CLOEXEC + close fd 7 in the keepalive child so it cannot hold this lock.
python3 -c 'import fcntl; flags=fcntl.fcntl(7, fcntl.F_GETFD); fcntl.fcntl(7, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)'

restarted=()

pid_cmd_ok() {
  local pidfile="$1" needle="$2" pid cmd
  if [[ -f "$pidfile" ]]; then
    pid=$(cat "$pidfile" 2>/dev/null || true)
    if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
      cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
      if [[ "$cmd" == *"$needle"* ]]; then
        echo "$pid"
        return 0
      fi
    fi
  fi
  return 1
}

is_running() {
  pid_cmd_ok "$PIDFILE" "supervise-edge.sh"
}

server_health_ok() {
  local code
  code=$(curl -sS -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/api/health 2>/dev/null || true)
  [[ "$code" == "200" ]]
}

autobet_ok() {
  local pid cmd
  if pid=$(pid_cmd_ok "$AUTOBET_PIDFILE" "autobet.js"); then
    return 0
  fi
  for pid in $(pgrep -f '[n]ode .*autobet.js' || true); do
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
    if [[ "$cmd" == *autobet.js* ]]; then
      return 0
    fi
  done
  return 1
}

ts_cli() {
  timeout 10 "$TS_CLI" --socket="$TS_SOCK" "$@"
}

ts_serve_ok() {
  local status
  if [[ ! -x "$TS_CLI" ]] || [[ ! -S "$TS_SOCK" ]]; then
    return 1
  fi
  status=$(ts_cli serve status 2>/dev/null || true)
  echo "$status" | grep -q 'proxy http://127.0.0.1:8787'
}

# Live tailnet HTTP probe via userspace SOCKS so MagicDNS is resolved by
# tailscaled, not the OS. Do not use a trailing-dot FQDN — serve returns 404 for it.
# Used for status only. A failed probe here must NEVER restart tailscaled.
TS_HEALTH_URL="http://nfl-edge-board.tail365470.ts.net/api/health"
ts_tailnet_http_ok() {
  local code
  code=$(curl -sS -m 5 --socks5-hostname 127.0.0.1:1055 -o /dev/null -w '%{http_code}' "$TS_HEALTH_URL" 2>/dev/null || true)
  [[ "$code" == "200" ]]
}

find_tailscaled_pid() {
  local pid cmd
  if pid=$(pid_cmd_ok "$TS_PIDFILE" "tailscaled"); then
    echo "$pid"
    return 0
  fi
  for pid in $(pgrep -f "$ROOT/tailscale/bin/tailscaled" || true); do
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
    if [[ "$cmd" == *tailscaled* ]] && [[ "$cmd" == *"$TS_DIR"* ]]; then
      echo "$pid"
      return 0
    fi
  done
  return 1
}

# Re-apply serve if missing. Never restart a live tailscaled from this script.
ensure_serve_only() {
  if [[ ! -x "$TS_CLI" ]] || [[ ! -S "$TS_SOCK" ]]; then
    return 1
  fi
  if ts_serve_ok; then
    return 0
  fi
  echo "tailscale serve missing; re-applying (no tailscaled restart)"
  timeout 15 ts_cli serve --bg --http=80 --yes http://127.0.0.1:8787 >/dev/null 2>&1 || true
}

ensure_keepalive_5m() {
  local pid
  if pid=$(pid_cmd_ok "$KEEPALIVE_PIDFILE" "keepalive-5m.sh"); then
    return 0
  fi
  if [[ ! -x "$KEEPALIVE" ]]; then
    return 0
  fi
  nohup setsid bash "$KEEPALIVE" >> "$KEEPALIVE_LOG" 2>&1 7>&- &
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    sleep 0.2
    if pid_cmd_ok "$KEEPALIVE_PIDFILE" "keepalive-5m.sh" >/dev/null; then
      return 0
    fi
  done
  return 0
}

# --- start supervisor if needed ---
if pid=$(is_running); then
  :
else
  nohup setsid bash "$SCRIPT" >> "$NOHUP_LOG" 2>&1 7>&- &
  i=0
  while (( i < 20 )); do
    sleep 0.2
    if pid=$(is_running); then
      restarted+=("supervisor")
      break
    fi
    i=$((i + 1))
  done
  if ! pid=$(is_running); then
    echo "supervisor start failed; see $NOHUP_LOG"
    exit 1
  fi
  # Give the new supervisor a moment to adopt/start children.
  sleep 2
fi

# If supervisor is up but board/autobet are down, wait one supervisor loop.
if ! server_health_ok; then
  sleep 12
fi
if ! autobet_ok; then
  sleep 12
fi

# Tailscale: never restart a live tailscaled here (not on Self.Online=false,
# not on a single failed probe). If the process is dead, supervise-edge.sh
# will start it on its next loop. If serve is missing, re-apply serve only.
if find_tailscaled_pid >/dev/null; then
  ensure_serve_only || true
fi

ensure_keepalive_5m || true

# --- status ---
sup_pid=$(is_running || true)
if server_health_ok; then server_s=up; else server_s=down; fi
if autobet_ok; then autobet_s=up; else autobet_s=down; fi
if tpid=$(find_tailscaled_pid); then
  if ts_tailnet_http_ok; then
    ts_s=up
  else
    ts_s=up-probe-pending
  fi
else
  tpid=
  ts_s=down
fi

if (( ${#restarted[@]} )); then
  IFS=', '
  echo "restarted: ${restarted[*]} (supervisor=${sup_pid:-none} server=$server_s autobet=$autobet_s tailscale=$ts_s pid=${tpid:-none})"
  unset IFS
else
  echo "already running (supervisor=${sup_pid:-none} server=$server_s autobet=$autobet_s tailscale=$ts_s pid=${tpid:-none})"
fi

# Exit 0 when supervisor and server are up and tailscaled is running.
# Self.Online=false or a single probe flake does not fail this script.
if [[ -n "${sup_pid:-}" && "$server_s" == "up" && "$ts_s" != "down" ]]; then
  exit 0
fi
exit 1
