#!/usr/bin/env bash
# Runs a command and keeps the computer awake until it exits (card «stop computer pauses that
# stretch long jobs»): a bake-off slot on a Mac that sleeps loses minutes it then counts as time.
#
#   scripts/keep-awake.sh node bakeoff/referee.ts slot --slot A1 --connector claude
#
# On macOS, `caffeinate -dims -w <pid>` holds off display, idle and system sleep for as long as the
# command runs. The command replaces this script (exec), so it keeps the terminal (the drill needs
# it), its own exit status, and the pid caffeinate waits for. Elsewhere it just runs the command.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "Usage: scripts/keep-awake.sh <command> [args…]" >&2
  exit 64
fi

if [ "$(uname -s)" = Darwin ] && command -v caffeinate >/dev/null 2>&1; then
  caffeinate -dims -w "$$" </dev/null &
else
  echo "keep-awake: not on macOS (no caffeinate); running the command without holding the computer awake." >&2
fi
exec "$@"
