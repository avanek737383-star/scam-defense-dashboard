#!/bin/zsh
PROJECT_DIR="/Users/avanek/Documents/AI Projects/Scam-Defense-Dashboard"
TAILSCALE="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
LOCK="$PROJECT_DIR/data/terminal-session.lock"
# Only signal processes whose command matches this project, even if a PID was reused.
for kind in server launcher; do
  file="$LOCK/$kind.pid"
  [[ -f "$file" ]] || continue
  pid=$(<"$file")
  [[ "$pid" == <-> ]] || continue
  process_cmd=$(/bin/ps -p "$pid" -o command= 2>/dev/null)
  expected="$PROJECT_DIR/server.mjs"
  [[ "$kind" == launcher ]] && expected="$PROJECT_DIR/launch-dashboard.command"
  if [[ "$process_cmd" == *"$expected"* ]]; then kill -TERM "$pid" 2>/dev/null || true; fi
done
# Clear only this project's dedicated routes; leave other Tailscale services running.
"$TAILSCALE" funnel --https=443 off >/dev/null 2>&1 || true
"$TAILSCALE" serve --https=10000 off >/dev/null 2>&1 || true
sleep 0.3
if [[ -d "$LOCK" ]]; then
  active=0
  for file in "$LOCK/server.pid" "$LOCK/launcher.pid"; do
    [[ -f "$file" ]] || continue
    pid=$(<"$file")
    [[ "$pid" == <-> ]] && kill -0 "$pid" 2>/dev/null && active=1
  done
  if (( ! active )); then rm -f "$LOCK/server.pid" "$LOCK/launcher.pid"; rmdir "$LOCK" 2>/dev/null || true; fi
fi
echo 'Stop requested. The dashboard Terminal will show shutdown completion.'
