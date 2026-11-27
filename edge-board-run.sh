#!/bin/bash
# Runs the Edge Board for macOS launchd (always-on). launchd restarts it after any exit (crash, code update, reboot).
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$HOME/.local/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh" >/dev/null 2>&1
# launchd doesn't load your Terminal settings, so look for node in every usual place
NODE="$(command -v node 2>/dev/null)"
for c in /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.volta/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node "$HOME"/.asdf/shims/node /usr/bin/node; do
  [ -n "$NODE" ] && break; [ -x "$c" ] && NODE="$c"
done
if [ -z "$NODE" ]; then echo "$(date) edge-board-run: node not found; open Terminal and run: which node"; sleep 30; exit 1; fi
echo "$(date) starting board with $NODE"
# caffeinate -i -s: keep the Mac from idle/system sleeping while the board runs (the screen can still turn off)
exec /usr/bin/caffeinate -i -s "$NODE" server.js
