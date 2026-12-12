#!/usr/bin/env bash
# sync-portfolio-stats.sh
# Syncs Scam Defense persistent metrics to the remote portfolio website (stats.html)
# over Tailscale SSH, rebuilds search index, and pushes changes if updated.
# Publishing happens from a fresh worktree of origin/master on the remote —
# never from the remote's main working tree (reworked 2026-12-04).

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_FILE="${PROJECT_DIR}/data/state.json"
REMOTE_HOST="avanek@100.87.81.52"
REMOTE_REPO="/home/avanek/agy-work/portfolio"

if [[ ! -f "$STATE_FILE" ]]; then
  echo "[sync-stats] State file not found: $STATE_FILE"
  exit 0
fi

# Extract stats using node or python3
read -r TOTAL_CALLS TOTAL_SECS TOTAL_VMS ACTIVE_TARGETS < <(python3 -c "
import json, sys
try:
    with open('$STATE_FILE', 'r') as f:
        d = json.load(f)
    stats = d.get('stats', {})
    calls = int(stats.get('totalCalls', 0))
    secs = int(stats.get('totalDurationSeconds', 0))
    vms = int(stats.get('totalVoicemails', 0))
    targets = len(d.get('cases', []))
    print(f'{calls} {secs} {vms} {targets}')
except Exception as e:
    sys.exit(1)
")

DURATION_MIN=$(( (TOTAL_SECS + 30) / 60 ))

echo "[sync-stats] Local metrics: ${TOTAL_CALLS} calls, ${DURATION_MIN}m airtime (${TOTAL_SECS}s), ${TOTAL_VMS} voicemails, ${ACTIVE_TARGETS} targets."

# Check if remote host is reachable via SSH over Tailscale
if ! ssh -o BatchMode=yes -o ConnectTimeout=4 "$REMOTE_HOST" true 2>/dev/null; then
  echo "[sync-stats] Remote host $REMOTE_HOST unreachable via Tailscale SSH. Skipping sync."
  exit 0
fi

echo "[sync-stats] Remote host reachable. Updating stats.html..."

ssh -T "$REMOTE_HOST" bash <<EOF
set -euo pipefail
cd "$REMOTE_REPO"
git fetch --quiet origin master
# Worktree under remote home, NEVER /tmp: NUC /tmp is a 1.9GB tmpfs
# that fills up and kills the checkout (Dec 12, 2026 BP sync failure).
WT_DIR="/home/avanek/.portfolio-sync-scam-wt"
git worktree remove --force "\$WT_DIR" >/dev/null 2>&1 || rm -rf "\$WT_DIR"
git worktree prune >/dev/null 2>&1 || true
cleanup() { git -C "$REMOTE_REPO" worktree remove --force "\$WT_DIR" >/dev/null 2>&1 || true; }
trap cleanup EXIT
git worktree add --detach "\$WT_DIR" origin/master >/dev/null
cd "\$WT_DIR"

python3 - <<PY
import re

calls = "$TOTAL_CALLS"
duration_min = "$DURATION_MIN"
vms = "$TOTAL_VMS"
targets = "$ACTIVE_TARGETS"

with open("stats.html", "r", encoding="utf-8") as f:
    content = f.read()

# Update call count
content = re.sub(
    r'(<strong class="telemetry-value" id="stat-scam-calls">)[^<]*(</strong>)',
    rf'\g<1>{calls}\g<2>',
    content
)

# Update subtext
sub_text = f"{duration_min}m Airtime &bull; {vms} Voicemails &bull; {targets} Targets"
content = re.sub(
    r'(<span class="telemetry-sub" id="stat-scam-sub">)[^<]*(</span>)',
    rf'\g<1>{sub_text}\g<2>',
    content
)

with open("stats.html", "w", encoding="utf-8") as f:
    f.write(content)
PY

if git diff --quiet stats.html; then
  echo "[sync-stats] Remote stats.html is already up-to-date."
else
  git add stats.html
  git commit -m "Update live Scam Defense telemetry: ${TOTAL_CALLS} calls, ${DURATION_MIN}m airtime"
  python3 scripts/build-search-index.py >/dev/null
  if ! git diff --quiet data/search-index.json; then
    git add data/search-index.json
    git commit -m "Rebuild search index after Scam Defense telemetry sync"
  fi
  if ! git push origin HEAD:master; then
    git fetch --quiet origin master
    git rebase origin/master
    python3 scripts/build-search-index.py >/dev/null
    if ! git diff --quiet data/search-index.json; then
      git add data/search-index.json
      git commit -m "Rebuild search index after Scam Defense telemetry sync"
    fi
    git push origin HEAD:master
  fi
  echo "[sync-stats] Remote stats.html updated and pushed successfully."
fi
EOF
