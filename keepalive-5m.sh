#!/bin/bash
# Box-local 5-minute keep-alive. Starts once, sleeps 5 minutes, then every
# 5 minutes runs ensure-supervisor.sh (starts supervisor if down). Does not
# restart Tailscale on Self.Online=false or a single failed probe — the
# supervisor owns the 3x60s tailnet /api/health restart rule.
# One instance only (flock). Never writes supervise-restarts.log.
set -u
# Never hold ensure-supervisor.lock if that fd was inherited.
exec 7>&- 2>/dev/null || true
ROOT=/workspace/nfl-live
LOCK="$ROOT/keepalive-5m.lock"
PIDFILE="$ROOT/keepalive-5m.pid"
ENSURE="$ROOT/ensure-supervisor.sh"

exec 8>"$LOCK"
if ! flock -n 8; then
  exit 0
fi
echo $$ > "$PIDFILE"
while true; do
  sleep 300
  bash "$ENSURE" || true
done
