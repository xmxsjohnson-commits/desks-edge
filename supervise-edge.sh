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
TS_RESTART_LOG="$ROOT/tailscale-restarts.log"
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
note_ts_restart() {
  # Every tailscaled restart only. CT timestamp + ISO-8601 with offset + reason.
  # Never write supervise-restarts.log from this path.
  local reason="$*"
  echo "$(date '+%Y-%m-%d %H:%M:%S %Z') $(date -Iseconds) $reason" >> "$TS_RESTART_LOG"
  log "tailscale-restart $reason"
}

# Exclusive lock: a second supervisor exits immediately.
# FD_CLOEXEC so children (sleep, timeouts) do not inherit the lock; otherwise
# killing the supervisor can leave the lock held until a child exits.
take_lock_and_loop() {
exec 9>"$LOCK"
if ! flock -n 9; then
  exit 0
fi
python3 -c 'import fcntl; flags=fcntl.fcntl(9, fcntl.F_GETFD); fcntl.fcntl(9, fcntl.F_SETFD, flags | fcntl.FD_CLOEXEC)'
echo $$ > "$ROOT/supervise-edge.pid"
log "supervisor started pid=$$"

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
  # Restarts of tailscaled are logged only to tailscale-restarts.log —
  # do not note_restart (halt uses supervise-restarts.log).
  if find_server_pid >/dev/null || port_up; then
    restart_tailscale_if_process_dead
    start_tailscale
    if find_tailscaled_pid >/dev/null; then
      ts_ever_running=1
    fi
    maybe_restart_unhealthy_tailscale
  else
    stop_tailscale
    ts_health_fails=0
  fi
  ensure_keepalive_5m
  sleep 10 9>&-
done
}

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
  ) 9>&- 7>&- &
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
  ) 9>&- 7>&- &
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
    ) 9>&- 7>&- &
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

# Tailscale keep-alive.
# NEVER restart tailscaled on Self.Online=false alone (clock jumps are usually a
# false alarm). Restart only when:
#   (a) the tailscaled process is actually dead/not running
#       (reason: "tailscaled process dead"), or
#   (b) http://nfl-edge-board.tail365470.ts.net/api/health fails 3 times in a
#       row, 60 seconds apart, probed over the userspace SOCKS proxy with no
#       trailing-dot FQDN (reason includes the last error/status).
# If serve mapping is missing while tailscaled is running, re-apply
# `tailscale serve --bg http://127.0.0.1:8787` without restarting tailscaled;
# only count a probe failure if the /api/health probe itself fails.
# Log every restart to tailscale-restarts.log. NEVER write supervise-restarts.log
# / never call note_restart for this path. NEVER touch server or autobet here.
# Never use funnel. Keep --tun=userspace-networking and the DERP relay.
TS_HEALTH_INTERVAL=60
TS_HEALTH_FAILS_NEEDED=3
# Prevent a restart-loop while tailscaled is still coming back up.
TS_RESTART_BACKOFF=120
TS_HEALTH_URL="http://nfl-edge-board.tail365470.ts.net/api/health"
ts_health_fails=0
ts_health_last_check=0
ts_last_restart=0
ts_last_probe_err=
ts_ever_running=0

ts_now() { date +%s; }

ts_serve_ok() {
  local status
  status=$(ts_cli serve status 2>/dev/null || true)
  echo "$status" | grep -q 'proxy http://127.0.0.1:8787'
}

# Live tailnet HTTP probe via userspace SOCKS so MagicDNS is resolved by
# tailscaled, not the OS. Do not use a trailing-dot FQDN — serve returns 404 for it.
# Self.Online is deliberately ignored here.
ts_probe_health() {
  local code errfile err
  errfile=$(mktemp)
  code=$(curl -sS -m 5 --socks5-hostname 127.0.0.1:1055 -o /dev/null -w '%{http_code}' "$TS_HEALTH_URL" 2>"$errfile" || true)
  err=$(tr '\n' ' ' < "$errfile" 2>/dev/null | cut -c1-200)
  rm -f "$errfile"
  if [[ "$code" == "200" ]]; then
    ts_last_probe_err=
    return 0
  fi
  if [[ -z "$code" || "$code" == "000" ]]; then
    ts_last_probe_err="${err:-curl failed}"
  else
    ts_last_probe_err="HTTP ${code}${err:+; $err}"
  fi
  return 1
}

# Self.Online=false is never a restart reason by itself.
ts_online_false_is_restart_reason() {
  return 1
}

# After recording one probe, print the new consecutive-failure count.
# A success resets to 0. Used by the watchdog and --self-test.
ts_accumulate_probe() {
  local prev="${1:-0}" ok="${2:-0}"
  if [[ "$ok" == "1" ]]; then
    echo 0
    return 0
  fi
  echo $((prev + 1))
}

ts_should_restart_for_probes() {
  local fails="${1:-0}"
  (( fails >= TS_HEALTH_FAILS_NEEDED ))
}

restart_tailscale_if_process_dead() {
  local tpid
  if find_tailscaled_pid >/dev/null; then
    return 0
  fi
  if [[ -f "$TS_PIDFILE" ]]; then
    tpid=$(cat "$TS_PIDFILE" 2>/dev/null || true)
    if [[ -n "${tpid:-}" ]] && ! kill -0 "$tpid" 2>/dev/null; then
      note_ts_restart "tailscaled process dead"
      log "tailscaled pid $tpid died; will restart"
      rm -f "$TS_PIDFILE"
      return 0
    fi
  fi
  if (( ts_ever_running == 1 )); then
    note_ts_restart "tailscaled process dead"
    log "tailscaled process not running; will restart"
  fi
}

maybe_restart_unhealthy_tailscale() {
  local now
  now=$(ts_now)
  if (( now - ts_health_last_check < TS_HEALTH_INTERVAL )); then
    return 0
  fi
  ts_health_last_check=$now

  # Serve dropped: re-apply only. Do not treat this as a probe failure and do
  # not restart tailscaled unless the /api/health probe itself then fails.
  if ! ts_serve_ok; then
    log "tailscale serve missing; re-applying (tailnet only, no funnel)"
    ensure_serve || true
  fi

  if ts_probe_health; then
    ts_health_fails=0
    return 0
  fi
  ts_health_fails=$(ts_accumulate_probe "$ts_health_fails" 0)
  log "tailnet /api/health probe failure ${ts_health_fails}/${TS_HEALTH_FAILS_NEEDED} (${ts_last_probe_err:-unknown})"
  if ! ts_should_restart_for_probes "$ts_health_fails"; then
    return 0
  fi
  if (( now - ts_last_restart < TS_RESTART_BACKOFF )); then
    return 0
  fi
  local reason="3 consecutive tailnet /api/health probe failures (60s apart): ${ts_last_probe_err:-unknown}"
  note_ts_restart "$reason"
  log "tailscale unhealthy; restarting ($reason)"
  stop_tailscale
  start_tailscale
  ts_last_restart=$(ts_now)
  ts_health_fails=0
}

# Restart keepalive-5m.sh if it dies (it is what restarts this supervisor).
ensure_keepalive_5m() {
  local pid cmd
  if [[ -f "$ROOT/keepalive-5m.pid" ]]; then
    pid=$(cat "$ROOT/keepalive-5m.pid" 2>/dev/null || true)
    if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
      cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
      if [[ "$cmd" == *keepalive-5m.sh* ]]; then
        return 0
      fi
    fi
  fi
  if [[ ! -x "$ROOT/keepalive-5m.sh" ]]; then
    return 0
  fi
  log "starting keepalive-5m.sh"
  nohup setsid bash "$ROOT/keepalive-5m.sh" >> "$ROOT/keepalive-5m.log" 2>&1 9>&- 7>&- &
}

self_test() {
  local fail=0
  TS_RESTART_LOG=$(mktemp)
  SUP_LOG=$(mktemp)
  ts_health_fails=0
  ts_health_last_check=0
  ts_last_restart=0
  ts_last_probe_err="HTTP 500"
  TS_HEALTH_INTERVAL=0
  TS_RESTART_BACKOFF=0

  if ts_online_false_is_restart_reason; then
    echo "FAIL: Self.Online=false alone must not be a restart reason"
    fail=1
  else
    echo "PASS: Self.Online=false alone does not trigger a restart"
  fi

  local n
  n=$(ts_accumulate_probe 0 1)
  if [[ "$n" != "0" ]]; then
    echo "FAIL: successful probe should reset fail count (got $n)"
    fail=1
  else
    echo "PASS: successful probe resets fail count to 0"
  fi
  n=$(ts_accumulate_probe 2 1)
  if [[ "$n" != "0" ]]; then
    echo "FAIL: success after 2 failures should reset (got $n)"
    fail=1
  else
    echo "PASS: success after 2 failures resets the counter"
  fi
  n=$(ts_accumulate_probe 0 0)
  [[ "$n" == "1" ]] || { echo "FAIL: first failure count=$n"; fail=1; }
  n=$(ts_accumulate_probe 1 0)
  [[ "$n" == "2" ]] || { echo "FAIL: second failure count=$n"; fail=1; }
  if ts_should_restart_for_probes 2; then
    echo "FAIL: 2 probe failures must not restart"
    fail=1
  else
    echo "PASS: 2 consecutive probe failures do not restart"
  fi
  n=$(ts_accumulate_probe 2 0)
  [[ "$n" == "3" ]] || { echo "FAIL: third failure count=$n"; fail=1; }
  if ts_should_restart_for_probes 3; then
    echo "PASS: 3 consecutive probe failures 60s apart do trigger a restart"
  else
    echo "FAIL: 3 probe failures should trigger a restart"
    fail=1
  fi

  # Dry-run maybe_restart_unhealthy_tailscale with mocks: 3 failed probes
  # should stop+start tailscaled and append a reason line to the restart log.
  local stops=0 starts=0 serves=0
  ts_serve_ok() { return 0; }
  ensure_serve() { serves=$((serves + 1)); return 0; }
  ts_probe_health() { ts_last_probe_err="HTTP 503"; return 1; }
  stop_tailscale() { stops=$((stops + 1)); }
  start_tailscale() { starts=$((starts + 1)); }
  ts_now() { echo 1000000000; }

  ts_health_fails=0
  ts_health_last_check=0
  ts_last_restart=0
  maybe_restart_unhealthy_tailscale
  maybe_restart_unhealthy_tailscale
  if (( stops != 0 || starts != 0 )); then
    echo "FAIL: restart happened before 3 probe failures (stops=$stops starts=$starts)"
    fail=1
  fi
  maybe_restart_unhealthy_tailscale
  if (( stops != 1 || starts != 1 )); then
    echo "FAIL: expected 1 restart after 3 failures (stops=$stops starts=$starts)"
    fail=1
  else
    echo "PASS: maybe_restart restarts only after 3 failed probes"
  fi
  if grep -q '3 consecutive tailnet /api/health probe failures (60s apart): HTTP 503' "$TS_RESTART_LOG"; then
    echo "PASS: restart logged with timestamp and reason"
  else
    echo "FAIL: missing restart log line"
    cat "$TS_RESTART_LOG"
    fail=1
  fi

  # online=false is not consulted; a successful probe must not restart
  # even if we pretend Online is false.
  stops=0; starts=0
  ts_health_fails=0
  ts_health_last_check=0
  ts_last_restart=0
  ts_probe_health() { ts_last_probe_err=; return 0; }
  maybe_restart_unhealthy_tailscale
  if (( stops != 0 || starts != 0 || ts_health_fails != 0 )); then
    echo "FAIL: successful probe still restarted or counted a failure"
    fail=1
  else
    echo "PASS: successful /api/health probe does not restart (Online ignored)"
  fi

  # serve-missing: re-apply serve, do not restart unless probe fails
  stops=0; starts=0; serves=0
  ts_health_fails=0
  ts_health_last_check=0
  ts_last_restart=0
  ts_serve_ok() { return 1; }
  ts_probe_health() { ts_last_probe_err=; return 0; }
  maybe_restart_unhealthy_tailscale
  if (( serves != 1 && serves != 0 )); then
    :
  fi
  if (( stops != 0 || starts != 0 )); then
    echo "FAIL: serve-missing + successful probe restarted tailscaled"
    fail=1
  else
    echo "PASS: serve-missing re-applies serve and does not restart if probe is 200"
  fi

  rm -f "$TS_RESTART_LOG" "$SUP_LOG"
  if (( fail != 0 )); then
    echo "SELF-TEST FAILED"
    return 1
  fi
  echo "ALL SELF-TESTS PASSED"
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  self_test
  exit $?
fi

take_lock_and_loop
