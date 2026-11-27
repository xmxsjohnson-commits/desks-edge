#!/bin/bash
# Undo: stops the background board and removes it from login. (Power settings stay; System Settings → Energy to change them.)
launchctl bootout gui/$(id -u)/com.edgeboard.server 2>/dev/null; rm -f "$HOME/Library/LaunchAgents/com.edgeboard.server.plist"
echo "Background board stopped. Use 'Start NFL Board.command' to run it in Terminal again."; read -n1 -p "Press any key to close."
