#!/bin/bash
# Shares this Mac's NFL Edge Board with YOUR Tailscale devices only (never the public internet),
# and fills in your Tailscale login on the board. You still pick your PIN on the board yourself.
cd "$(dirname "$0")"
TS="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
if [ ! -x "$TS" ]; then echo "Tailscale app not found in /Applications. Install it, sign in, then run this again."; read -p "Press Enter to close"; exit 1; fi
"$TS" serve --bg --http=80 http://127.0.0.1:8787 || { echo "tailscale serve failed (see above)."; read -p "Press Enter to close"; exit 1; }
JSON="$("$TS" status --json)"
INFO="$(printf '%s' "$JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const me=j.Self||{};const u=(j.User||{})[me.UserID]||{};
const dns=String(me.DNSName||"").replace(/\.$/,"");console.log(JSON.stringify({login:u.LoginName||"",dns}));});')"
LOGIN="$(printf '%s' "$INFO" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).login))')"
DNS="$(printf '%s' "$INFO" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).dns))')"
if [ -n "$LOGIN" ]; then
  node -e 'const fs=require("fs"),f="config.json",c=JSON.parse(fs.readFileSync(f,"utf8"));c.remoteLogin=process.argv[1];fs.writeFileSync(f,JSON.stringify(c,null,2))' "$LOGIN"
fi
echo
echo "Done. Board shared on your tailnet only."
echo "Tailscale login saved on the board: ${LOGIN:-'(not found - type it on the board)'}"
echo
echo "On your iPad/iPhone open:  http://$DNS"
echo
echo "Last step on this Mac: Results -> Remote betting -> type a PIN -> check On -> Save remote."
read -p "Press Enter to close"
