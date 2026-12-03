#!/bin/zsh
# Double-click on a Mac to start TorqueTalk. Close the window or press Ctrl+C to stop.
cd "$(dirname "$0")"
[ -f ~/.zshenv ] && source ~/.zshenv
command -v node >/dev/null || { echo "Node.js is not installed: get it from https://nodejs.org (v20 or newer)."; read; exit 1; }
npm start
