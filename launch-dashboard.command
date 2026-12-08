#!/bin/zsh

# Open a service page as a TAB in Safari's current window (not a new window).
# If Safari has no window open, a new window is created for the page.
# Falls back to plain `open` if the AppleScript route fails.
open_in_safari_tab() {
  local url="$1"
  if [ -d "/Applications/Safari.app" ]; then
    if osascript - "$url" <<'APPLESCRIPT'
on run argv
  set targetURL to item 1 of argv
  tell application "Safari"
    if (count of windows) > 0 then
      tell front window
        set current tab to (make new tab with properties {URL:targetURL})
      end tell
    else
      make new document with properties {URL:targetURL}
    end if
    activate
  end tell
end run
APPLESCRIPT
    then
      return 0
    fi
  fi
  open "$url"
}
set -eu
export PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
umask 077
PROJECT_DIR="/Users/avanek/Documents/AI Projects/Scam-Defense-Dashboard"
TAILSCALE="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
LOCK="$PROJECT_DIR/data/terminal-session.lock"
cd "$PROJECT_DIR"
mkdir -p data
if ! mkdir "$LOCK" 2>/dev/null; then
  echo 'A dashboard session is already running or starting. Use its Terminal window.'
  echo 'If the previous session crashed, use the Stop app once before restarting.'
  exit 0
fi
print -r -- "$$" > "$LOCK/launcher.pid"
server_pid=''
cleaned=0
serve_active=0
funnel_active=0
cleanup() {
  (( cleaned )) && return 0
  cleaned=1
  trap '' INT TERM
  echo '\nShutting down dashboard and active calls…'
  if [[ -n "$server_pid" ]] && kill -0 "$server_pid" 2>/dev/null; then
    kill -TERM "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  "$TAILSCALE" funnel --https=443 off >/dev/null 2>&1 || true
  (( serve_active )) && "$TAILSCALE" serve --https=10000 off >/dev/null 2>&1 || true
  rm -f "$LOCK/server.pid" "$LOCK/launcher.pid"
  rmdir "$LOCK" 2>/dev/null || true
  echo 'Dashboard stopped. Its network routes and screen-awake lock are released.'
}
trap cleanup EXIT
trap 'cleanup; exit 0' INT TERM
if curl -fsS --max-time 1 http://127.0.0.1:8787/ >/dev/null 2>&1; then
  echo 'Port 8787 is already in use. Stop the existing dashboard before starting this session.'
  exit 1
fi
/opt/homebrew/bin/node --env-file-if-exists="$PROJECT_DIR/.env" "$PROJECT_DIR/server.mjs" &
server_pid=$!
print -r -- "$server_pid" > "$LOCK/server.pid"
ready=0
for i in {1..100}; do
  if ! kill -0 "$server_pid" 2>/dev/null; then echo 'Dashboard exited during startup.'; exit 1; fi
  if curl -fsS --max-time 1 http://127.0.0.1:8787/ >/dev/null 2>&1; then ready=1; break; fi
  sleep 0.1
done
if (( ! ready )); then echo 'Dashboard did not start.'; exit 1; fi
"$TAILSCALE" serve --bg --https=10000 http://127.0.0.1:8787
serve_active=1
"$TAILSCALE" funnel --bg --https=443 http://127.0.0.1:8788
funnel_active=1
echo '\nScam Defense Dashboard is running.'
echo 'Keep this Terminal window open. Press Control+C here to shut everything down.'
echo 'The Stop app in Desktop/mining et. al cmds is the backup stop control.'
echo 'Starting the dashboard does not place a call.'
if [[ -x "${PROJECT_DIR}/scripts/sync-portfolio-stats.sh" ]]; then
  "${PROJECT_DIR}/scripts/sync-portfolio-stats.sh" &
fi
open_in_safari_tab "http://127.0.0.1:8787/"
# "reo" keystroke watcher (replaces the bare wait): type r-e-o — any case,
# no Enter — in this tab to re-open the dashboard tab. The server keeps
# running. Ctrl+C, stdin EOF, or the server exiting still shut everything
# down through the cleanup trap above.
( while kill -0 "$server_pid" 2>/dev/null; do sleep 1; done; kill -HUP $$ 2>/dev/null ) &
reo_watchdog=$!
echo 'Just type reo here anytime to re-open the page tab — no Enter needed.'
reo_p1=''
reo_p2=''
while kill -0 "$server_pid" 2>/dev/null; do
  reo_ch=''
  if read -k 1 reo_ch; then
    reo_cand="${reo_p2}${reo_p1}${reo_ch}"
    if [[ "$reo_cand" == [rR][eE][oO] ]]; then
      open_in_safari_tab "http://127.0.0.1:8787/"
      reo_p1=''
      reo_p2=''
    else
      reo_p2="$reo_p1"
      reo_p1="$reo_ch"
    fi
  else
    break
  fi
done
kill "$reo_watchdog" 2>/dev/null || true
wait "$server_pid" 2>/dev/null || true
