#!/bin/bash
cd "$(dirname "$0")"
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.volta/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && . "$HOME/.nvm/nvm.sh"
if ! command -v node >/dev/null; then echo; echo "Node.js is not installed. Get the LTS version at https://nodejs.org then run this again."; read -n1; exit 1; fi
(sleep 2; open -a "Google Chrome" http://localhost:8787 || open http://localhost:8787) &
while true; do node server.js; [ $? -eq 75 ] || break; sleep 1; done
