#!/bin/bash
# One-time setup: runs the Edge Board (and its arb bot) in the background, starts it at login, restarts it if it ever stops,
# and keeps the Mac awake + back on after a power cut. Double-click it once. It asks for your Mac password (for the power settings).
cd "$(dirname "$0")"
DIR="$(pwd)"; PL="$HOME/Library/LaunchAgents/com.edgeboard.server.plist"
chmod +x edge-board-run.sh
mkdir -p "$HOME/Library/LaunchAgents" data
cat > "$PL" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.edgeboard.server</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$DIR/edge-board-run.sh</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>StandardOutPath</key><string>$DIR/data/board.log</string>
  <key>StandardErrorPath</key><string>$DIR/data/board.log</string>
</dict></plist>
PLIST
echo "1/3  Stopping the board that runs in Terminal (it comes right back in the background)…"
pkill -f "node server.js" 2>/dev/null; sleep 2
launchctl bootout gui/$(id -u)/com.edgeboard.server 2>/dev/null
launchctl bootstrap gui/$(id -u) "$PL" && echo "     Board is now always-on (starts at login, restarts itself)."
echo "2/3  Power settings: never sleep on its own, restart after a power cut, wake for network. Enter your Mac password:"
sudo pmset -a sleep 0 disksleep 0 autorestart 1 womp 1 && echo "     Done."
sleep 4
if curl -s -o /dev/null -w "%{http_code}" http://localhost:8787/api/arb | grep -q 200; then echo "3/3  Board answers on http://localhost:8787 ✅"; else echo "3/3  Board not answering yet. Wait 10 seconds and open http://localhost:8787 (log: data/board.log)"; fi
echo; echo "You can close this window. Don't use 'Start NFL Board.command' anymore (it would start a second copy)."
read -n1 -p "Press any key to close."
