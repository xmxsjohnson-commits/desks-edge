#!/bin/bash
# Start supervise-edge.sh if it is not already running; otherwise leave it.
# Also verify board, autobet, and Tailscale (Self.Online=true). If Tailscale is
# offline or tailscaled is not responding, stop its pid so the supervisor loop
# restarts it (re-applies serve). Never write supervise-restarts.log.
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
ENSURE_LOCK="$ROOT/ensure-supervisor.lock"

# One health-check at a time (the 5-min loop, an hourly routine, and a
# manual run must not all bounce tailscaled together).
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

# Prints "state online" (e.g. "Running true") or nothing on failure. Never prints raw JSON.
ts_state() {
  local json parsed
  if [[ ! -x "$TS_CLI" ]] || [[ ! -S "$TS_SOCK" ]]; then
    return 1
  fi
  json=$(timeout 10 "$TS_CLI" --socket="$TS_SOCK" status --json 2>/dev/null) || true
  if [[ -z "${json:-}" ]]; then
    return 1
  fi
  parsed=$(printf '%s' "$json" | jq -r '[.BackendState // "unknown", (if .Self.Online == true then "true" else "false" end)] | join(" ")' 2>/dev/null) || true
  if [[ -z "${parsed:-}" ]]; then
    return 1
  fi
  printf '%s\n' "$parsed"
}

ts_online() {
  local parsed state online
  parsed=$(ts_state) || return 1
  state=${parsed%% *}
  online=${parsed#* }
  [[ "$state" == "Running" && "$online" == "true" ]]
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

# Stop the supervisor-owned tailscaled so supervise-edge.sh starts it again.
restart_tailscale_via_supervisor() {
  local pid _
  pid=$(find_tailscaled_pid || true)
  if [[ -n "${pid:-}" ]]; then
    kill -CONT "$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    for _ in 1 2 3 4 5; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 1
    done
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
      sleep 0.5
    fi
  fi
  rm -f "$TS_PIDFILE"
  # Wait for the supervisor loop (~10s) to restart tailscaled and for Online=true.
  local i
  for i in $(seq 1 30); do
    sleep 1
    if ts_online; then
      return 0
    fi
  done
  return 1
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
  nohup setsid bash "$SCRIPT" >> "$NOHUP_LOG" 2>&1 &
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

# Tailscale: restart via supervisor if Self.Online is not true or the daemon is unresponsive.
if ! ts_online; then
  restart_tailscale_via_supervisor || true
  restarted+=("tailscale")
fi

ensure_keepalive_5m || true

# --- status ---
sup_pid=$(is_running || true)
if server_health_ok; then server_s=up; else server_s=down; fi
if autobet_ok; then autobet_s=up; else autobet_s=down; fi
if ts_online; then ts_s=Online; else ts_s=Offline; fi

if (( ${#restarted[@]} )); then
  IFS=', '
  echo "restarted: ${restarted[*]} (supervisor=${sup_pid:-none} server=$server_s autobet=$autobet_s tailscale=$ts_s)"
  unset IFS
else
  echo "already running (supervisor=${sup_pid:-none} server=$server_s autobet=$autobet_s tailscale=$ts_s)"
fi

if [[ -n "${sup_pid:-}" && "$server_s" == "up" && "$ts_s" == "Online" ]]; then
  exit 0
fi
exit 1
