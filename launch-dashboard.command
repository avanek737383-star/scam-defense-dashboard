#!/bin/zsh

# Open a service page as a TAB in Safari's current window (not a new window).
# Manual use only (the reo keystroke below): startup no longer auto-opens
# Safari (Andrew, Dec 11, 2026) — it just prints the address.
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
  # A leftover lock whose recorded PIDs are both dead is stale — the
  # previous session died without cleanup (crash, Finder hang, reboot).
  # Clear it and retry once instead of refusing to start. (Dec 8, 2026:
  # a lock from before a reboot blocked relaunch even though nothing
  # was running.)
  stale=1
  for pf in "$LOCK/launcher.pid" "$LOCK/server.pid"; do
    if [[ -f "$pf" ]]; then
      p="$(cat "$pf" 2>/dev/null)"
      if [[ -n "$p" ]] && kill -0 "$p" 2>/dev/null; then stale=0; fi
    fi
  done
  if (( stale )); then
    echo 'Found a stale session lock from a previous session that did not shut down cleanly. Clearing it.'
    rm -rf "$LOCK"
    if ! mkdir "$LOCK" 2>/dev/null; then
      echo 'A dashboard session is already running or starting. Use its Terminal window.'
      exit 0
    fi
  else
    echo 'A dashboard session is already running or starting. Use its Terminal window.'
    echo 'If the previous session crashed, use the Stop app once before restarting.'
    exit 0
  fi
fi
print -r -- "$$" > "$LOCK/launcher.pid"
# Session logging (Dec 9, 2026): mirror everything this launcher and the
# server print — startup banners, warnings, call activity, shutdown —
# to a per-session log file under data/logs/. The Terminal tab stays the
# live view; the log is the black box, so an unexpected exit leaves
# evidence behind instead of dying with its tab (the Dec 9 mystery: a
# closed tab took the session's whole output history with it). Past
# logs prune to the newest 30. If tee is somehow unavailable the
# launcher runs exactly as before, unlogged.
if [[ -x /usr/bin/tee ]]; then
  SESSION_LOG_DIR="$PROJECT_DIR/data/logs"
  mkdir -p "$SESSION_LOG_DIR"
  SESSION_LOG="$SESSION_LOG_DIR/session-$(date +%Y%m%d-%H%M%S).log"
  find "$SESSION_LOG_DIR" -name 'session-*.log' -type f | sort -r | tail -n +31 | while read -r old_log; do rm -f "$old_log"; done
  exec > >(tee -a "$SESSION_LOG") 2>&1
  echo "Session log: $SESSION_LOG"
fi
server_pid=''
cleaned=0
deliberate=0
serve_active=0
funnel_active=0
cleanup() {
  (( cleaned )) && return 0
  cleaned=1
  trap '' INT TERM
  stty echo 2>/dev/null  # restore echo in case a signal landed mid-reo-watch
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
# Self-close this Terminal tab on a DELIBERATE Ctrl+C only (the INT/TERM
# trap above arms it). A server crash or any other exit leaves the tab
# open with the evidence. The detached helper waits for the shell's
# session-save to finish, then closes this tab: the window itself when
# it is the only tab, otherwise just this tab via Cmd+W.
arm_self_close() {
  local self_tty
  self_tty="$(tty 2>/dev/null || true)"
  if [[ -n "$self_tty" && "$self_tty" != "not a tty" ]]; then
    ( sleep 1
      osascript - "$self_tty" <<'CLOSER'
on run argv
  set targetTTY to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if (tty of t) is targetTTY then
          if (count of tabs of w) is 1 then
            close w
          else
            set index of w to 1
            set selected of t to true
            tell application "System Events" to keystroke "w" using command down
          end if
          return
        end if
      end repeat
    end repeat
  end tell
end run
CLOSER
    ) >/dev/null 2>&1 &
    disown 2>/dev/null || true
  fi
}
trap 'deliberate=1; cleanup; arm_self_close; exit 0' INT TERM HUP
if curl -fsS --max-time 1 http://127.0.0.1:8787/ >/dev/null 2>&1; then
  echo 'Port 8787 is already in use. Stop the existing dashboard before starting this session.'
  exit 1
fi
# Derive the Twilio webhook base from the node's CURRENT Tailscale DNS
# name (Dec 8, 2026): the original node name's funnel silently stopped
# routing after the node was renamed (Twilio got HTTP 502 while the
# current name's funnel worked), so a hardcoded public base goes stale.
# Exporting it here overrides the .env value for this process only.
WEBHOOK_HOST=$("$TAILSCALE" status --json 2>/dev/null | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null)
if [[ -n "$WEBHOOK_HOST" ]]; then
  export WEBHOOK_PUBLIC_BASE_URL="https://$WEBHOOK_HOST"
  echo "Twilio webhook base: $WEBHOOK_PUBLIC_BASE_URL"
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
# Verify the Twilio path before declaring readiness (Dec 8, 2026): when
# Twilio cannot reach the listener on 8788 its calls die in seconds and
# the panel sticks on "Queued with carrier..." with no error anywhere.
# Fail loud here instead. An unsigned probe must be answered 403 by the
# listener's signature gate.
twilio_ok=0
for i in {1..50}; do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 1 -X POST "http://127.0.0.1:8788/twilio/voice/outbound?id=launcher-probe" -d 'CallSid=probe' 2>/dev/null)
  if [[ "$code" == "403" ]]; then twilio_ok=1; break; fi
  sleep 0.2
done
if (( ! twilio_ok )); then
  echo ''
  echo 'WARNING: The Twilio listener on port 8788 is not answering.'
  echo 'Calls will stick on "Queued with carrier..." until this is fixed.'
  echo 'Tell Muse: "dashboard Twilio listener check failed at launch".'
fi
if ! "$TAILSCALE" funnel status 2>/dev/null | grep -q 'proxy http://127.0.0.1:8788'; then
  "$TAILSCALE" funnel --bg --https=443 http://127.0.0.1:8788 >/dev/null 2>&1 || true
fi
echo '\nScam Defense Dashboard is running.'
echo 'Keep this Terminal window open. Press Control+C here to shut everything down.'
echo 'The Stop app in Desktop/mining et. al cmds is the backup stop control.'
echo 'Starting the dashboard does not place a call.'
if [[ -x "${PROJECT_DIR}/scripts/sync-portfolio-stats.sh" ]]; then
  "${PROJECT_DIR}/scripts/sync-portfolio-stats.sh" </dev/null &
fi
TS_HOST=$("$TAILSCALE" status --json 2>/dev/null | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))' 2>/dev/null)
PAGE_URL="http://127.0.0.1:8787/"
if [[ -n "$TS_HOST" ]]; then
  PAGE_URL="https://$TS_HOST:10000/"
fi
# No auto-open (Andrew, Dec 11, 2026): print the address and let him
# open it himself. Typing reo (below) still opens a Safari tab on demand.
echo "Dashboard address: $PAGE_URL"
echo 'Not opening Safari automatically.'
# "reo" keystroke watcher (replaces the bare wait): type r-e-o — any case,
# no Enter — in this tab to re-open the dashboard tab. The server keeps
# running. Ctrl+C, stdin EOF, or the server exiting still shut everything
# down through the cleanup trap above.
( while kill -0 "$server_pid" 2>/dev/null; do sleep 1; done; kill -HUP $$ 2>/dev/null ) &
reo_watchdog=$!
if [[ -t 0 ]]; then
stty -echo 2>/dev/null  # traceless reo (Andrew, Dec 8, 2026): keys are detected, never displayed
echo 'Just type reo here anytime to open the page tab in Safari — no Enter needed.'
reo_p1=''
reo_p2=''
while kill -0 "$server_pid" 2>/dev/null; do
  reo_ch=''
  if read -s -k 1 reo_ch; then
    reo_cand="${reo_p2}${reo_p1}${reo_ch}"
    if [[ "$reo_cand" == [rR][eE][oO] ]]; then
      open_in_safari_tab "$PAGE_URL"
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
stty echo 2>/dev/null
else
wait "$server_pid" 2>/dev/null || true
fi
kill "$reo_watchdog" 2>/dev/null || true
wait "$server_pid" 2>/dev/null || true
