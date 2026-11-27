#!/bin/bash
# Supervises the NFL Edge Board server, autobet loop, and private Tailscale serve.
# One instance only (flock). Auto-restarts on crash. Does not start a second server.
# Tailscale: userspace networking + `tailscale serve` (tailnet only). NEVER use funnel.
set -u
ROOT=/workspace/nfl-live
CODE="$ROOT/nfl-live"
LOCK="$ROOT/supervise-edge.lock"
SUP_LOG="$ROOT/supervise-edge.log"
RESTART_LOG="$ROOT/supervise-restarts.log"
SERVER_LOG="$ROOT/server.log"
AUTOBET_LOG="$ROOT/autobet.log"
SERVER_PIDFILE="$ROOT/server.pid"
AUTOBET_PIDFILE="$ROOT/autobet.pid"
NODE=/usr/local/bin/node

# Private iPhone access (Tailscale). State lives here; do not store auth keys.
TS_DIR="$ROOT/tailscale"
TS_BIN="$TS_DIR/bin/tailscaled"
TS_CLI="$TS_DIR/bin/tailscale"
TS_STATE="$TS_DIR/state"
TS_SOCK="$TS_DIR/tailscaled.sock"
TS_LOG="$TS_DIR/tailscaled.log"
TS_PIDFILE="$TS_DIR/tailscaled.pid"
TS_SOCKS="127.0.0.1:1055"
TS_HTTPPROXY="127.0.0.1:1056"
# HTTP (port 80) is used because HTTPS Serve is not enabled on the tailnet.
# Never run `tailscale funnel`. Serve proxies to 127.0.0.1:8787 without rewriting Host
# to localhost (POSTs must stay 403 through the tailnet URL).

log() {
  echo "$(date '+%Y-%m-%d %H:%M:%S %Z') $*" >> "$SUP_LOG"
}
note_restart() {
  # ISO timestamp so autobet can count a crash loop ( >3 in 10 min ).
  # Only for server/autobet. Never call this for Tailscale.
  echo "$(date -Iseconds) $*" >> "$RESTART_LOG"
  log "restart-event $*"
}

# Exclusive lock: a second supervisor exits immediately.
# FD_CLOEXEC so children (sleep, timeouts) do not inherit the lock; otherwise
# killing the supervisor can leave the lock held until a child exits.
exec 9>"$LOCK"
if ! flock -n 9; then
  exit 0
fi
python3 -c 'import fcntl; flags=fcntl.fcntl(9, fcntl.F_GETFD); fcntl.fcntl(9, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)'
echo $$ > "$ROOT/supervise-edge.pid"
log "supervisor started pid=$$"

find_server_pid() {
  local pid cwd cmd
  if [[ -f "$SERVER_PIDFILE" ]]; then
    pid=$(cat "$SERVER_PIDFILE" 2>/dev/null || true)
    if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
      cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
      cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
      if [[ "$cwd" == "$CODE" ]] && [[ "$cmd" == *server.js* ]]; then
        echo "$pid"
        return 0
      fi
    fi
  fi
  for pid in $(pgrep -f '/usr/local/lib/nodejs/node server.js|/usr/local/bin/node server.js|[n]ode server.js' || true); do
    cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
    if [[ "$cwd" == "$CODE" ]]; then
      echo "$pid" > "$SERVER_PIDFILE"
      echo "$pid"
      return 0
    fi
  done
  return 1
}

port_up() {
  ss -tln 2>/dev/null | grep -q ':8787 '
}

start_server() {
  if find_server_pid >/dev/null; then
    return 0
  fi
  if port_up; then
    log "port 8787 already in use but server pid not found; not starting a second instance"
    return 1
  fi
  log "starting server.js"
  (
    cd "$CODE" || exit 1
    exec setsid "$NODE" server.js >> "$SERVER_LOG" 2>&1
  ) 9>&- &
  local pid=$!
  echo "$pid" > "$SERVER_PIDFILE"
  log "server started pid=$pid"
  # Give it a moment; if it died immediately, say so
  sleep 1
  if ! kill -0 "$pid" 2>/dev/null; then
    log "server exited immediately"
    return 1
  fi
}

start_autobet() {
  local pid
  if [[ -f "$AUTOBET_PIDFILE" ]]; then
    pid=$(cat "$AUTOBET_PIDFILE" 2>/dev/null || true)
    if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
      cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
      if [[ "$cmd" == *autobet.js* ]]; then
        return 0
      fi
    fi
  fi
  for pid in $(pgrep -f '[n]ode .*autobet.js' || true); do
    echo "$pid" > "$AUTOBET_PIDFILE"
    return 0
  done
  log "starting autobet.js"
  (
    cd "$ROOT" || exit 1
    exec setsid "$NODE" "$ROOT/autobet.js" >> "$AUTOBET_LOG" 2>&1
  ) 9>&- &
  pid=$!
  echo "$pid" > "$AUTOBET_PIDFILE"
  log "autobet started pid=$pid"
}

find_tailscaled_pid() {
  local pid cmd
  if [[ -f "$TS_PIDFILE" ]]; then
    pid=$(cat "$TS_PIDFILE" 2>/dev/null || true)
    if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
      cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
      if [[ "$cmd" == *tailscaled* ]]; then
        echo "$pid"
        return 0
      fi
    fi
  fi
  for pid in $(pgrep -f "$TS_BIN|$ROOT/tailscale/bin/tailscaled" || true); do
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
    if [[ "$cmd" == *tailscaled* ]] && [[ "$cmd" == *"$TS_DIR"* ]]; then
      echo "$pid" > "$TS_PIDFILE"
      echo "$pid"
      return 0
    fi
  done
  return 1
}

ts_cli() {
  # Always cap Tailscale CLI calls so a hung/SIGSTOP'd daemon cannot block the
  # supervisor loop (otherwise start_tailscale -> ensure_serve never returns
  # and the keep-alive health check never runs).
  timeout 10 "$TS_CLI" --socket="$TS_SOCK" "$@"
}

ensure_serve() {
  # Re-apply HTTP serve if missing. Never funnel. Never block on HTTPS admin prompts.
  local status
  if ! ts_cli status >/dev/null 2>&1; then
    return 1
  fi
  status=$(ts_cli serve status 2>/dev/null || true)
  if echo "$status" | grep -q 'proxy http://127.0.0.1:8787'; then
    return 0
  fi
  log "applying tailscale serve --http=80 -> 127.0.0.1:8787 (tailnet only, no funnel)"
  if timeout 15 ts_cli serve --bg --http=80 --yes http://127.0.0.1:8787 >> "$TS_LOG" 2>&1; then
    log "tailscale serve http/80 ready"
    return 0
  fi
  log "tailscale serve apply failed or timed out; see $TS_LOG"
  return 1
}

start_tailscale() {
  local pid
  if find_tailscaled_pid >/dev/null; then
    if [[ -S "$TS_SOCK" ]]; then
      ensure_serve || true
      return 0
    fi
  fi
  if [[ ! -x "$TS_BIN" ]] || [[ ! -x "$TS_CLI" ]]; then
    log "tailscale binaries missing under $TS_DIR/bin; not starting tailscale"
    return 1
  fi
  mkdir -p "$TS_DIR" "$TS_STATE"
  chmod 700 "$TS_DIR" "$TS_STATE"
  # stale socket if daemon is gone
  if [[ ! -S "$TS_SOCK" ]] || ! ts_cli status >/dev/null 2>&1; then
    rm -f "$TS_SOCK"
    log "starting tailscaled (userspace-networking)"
    (
      exec setsid "$TS_BIN" \
        --tun=userspace-networking \
        --statedir="$TS_STATE" \
        --socket="$TS_SOCK" \
        --socks5-server="$TS_SOCKS" \
        --outbound-http-proxy-listen="$TS_HTTPPROXY" \
        >> "$TS_LOG" 2>&1
    ) 9>&- &
    pid=$!
    echo "$pid" > "$TS_PIDFILE"
    log "tailscaled started pid=$pid"
    # wait briefly for the socket
    local i
    for i in 1 2 3 4 5 6 7 8 9 10; do
      if [[ -S "$TS_SOCK" ]] && ts_cli status >/dev/null 2>&1; then
        break
      fi
      sleep 0.5
    done
    if ! kill -0 "$pid" 2>/dev/null; then
      log "tailscaled exited immediately; see $TS_LOG"
      return 1
    fi
  fi
  # Already authorized: state reconnects on its own. Do not run `up` with an auth key here.
  ensure_serve || true
}

stop_tailscale() {
  local pid
  pid=$(find_tailscaled_pid || true)
  if [[ -z "${pid:-}" ]]; then
    rm -f "$TS_PIDFILE"
    return 0
  fi
  log "stopping tailscaled pid=$pid"
  # CONT first so a SIGSTOP'd / frozen process can receive TERM and KILL.
  kill -CONT "$pid" 2>/dev/null || true
  kill -TERM "$pid" 2>/dev/null || true
  local _
  for _ in 1 2 3 4 5; do
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$pid" 2>/dev/null; then
    log "tailscaled pid=$pid still running; sending KILL"
    kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$TS_PIDFILE"
}

# Tailscale keep-alive (Solomon-approved, freeze exception).
# Health-check at most every 60s: BackendState==Running AND Self.Online==true.
# After 3 consecutive failures, if the last tailscale restart was >=10 min ago,
# stop_tailscale then start_tailscale (re-applies serve). Log to supervise-edge.log.
# NEVER write supervise-restarts.log / never call note_restart for this path.
# NEVER touch server or autobet in this path. Never use funnel.
TS_HEALTH_INTERVAL=60
TS_HEALTH_FAILS_NEEDED=3
TS_RESTART_BACKOFF=600
ts_health_fails=0
ts_health_last_check=0
ts_last_restart=0
ts_health_state=unknown
ts_health_online=false

ts_health_ok() {
  local json parsed
  ts_health_state=unknown
  ts_health_online=false
  json=$(ts_cli status --json 2>/dev/null) || true
  if [[ -z "${json:-}" ]]; then
    return 1
  fi
  parsed=$(printf '%s' "$json" | jq -r '[.BackendState // "unknown", (if .Self.Online == true then "true" else "false" end)] | join(" ")' 2>/dev/null) || true
  if [[ -z "${parsed:-}" ]]; then
    return 1
  fi
  ts_health_state=${parsed%% *}
  ts_health_online=${parsed#* }
  if [[ "$ts_health_state" == "Running" && "$ts_health_online" == "true" ]]; then
    return 0
  fi
  return 1
}

maybe_restart_unhealthy_tailscale() {
  local now
  now=$(date +%s)
  if (( now - ts_health_last_check < TS_HEALTH_INTERVAL )); then
    return 0
  fi
  ts_health_last_check=$now
  if ts_health_ok; then
    ts_health_fails=0
    return 0
  fi
  ts_health_fails=$((ts_health_fails + 1))
  if (( ts_health_fails < TS_HEALTH_FAILS_NEEDED )); then
    return 0
  fi
  if (( now - ts_last_restart < TS_RESTART_BACKOFF )); then
    return 0
  fi
  log "tailscale unhealthy (${ts_health_state}/online=${ts_health_online}); restarting"
  stop_tailscale
  start_tailscale
  ts_last_restart=$(date +%s)
  ts_health_fails=0
}

# Adopt a server that is already running (do not restart a healthy instance).
if pid=$(find_server_pid); then
  log "adopting existing server pid=$pid"
else
  start_server
fi

while true; do
  if ! find_server_pid >/dev/null; then
    log "server not running; restarting"
    note_restart "server restart"
    start_server
  fi
  if find_server_pid >/dev/null || port_up; then
    start_autobet
  fi
  if [[ -f "$AUTOBET_PIDFILE" ]]; then
    apid=$(cat "$AUTOBET_PIDFILE" 2>/dev/null || true)
    if [[ -n "${apid:-}" ]] && ! kill -0 "$apid" 2>/dev/null; then
      log "autobet pid $apid died; will restart"
      note_restart "autobet restart"
      rm -f "$AUTOBET_PIDFILE"
    fi
  fi
  # Tailscale follows the board: up when 8787 is up, down when it is not.
  # Restarts of tailscaled are logged only — do not note_restart (halt uses that file).
  if find_server_pid >/dev/null || port_up; then
    if [[ -f "$TS_PIDFILE" ]]; then
      tpid=$(cat "$TS_PIDFILE" 2>/dev/null || true)
      if [[ -n "${tpid:-}" ]] && ! kill -0 "$tpid" 2>/dev/null; then
        log "tailscaled pid $tpid died; will restart"
        rm -f "$TS_PIDFILE"
      fi
    fi
    start_tailscale
    maybe_restart_unhealthy_tailscale
  else
    stop_tailscale
    ts_health_fails=0
  fi
  sleep 10 9>&-
done
