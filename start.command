#!/bin/bash
cd "$(dirname "$0")"
(sleep 2; open http://localhost:8787) &
node server.js
