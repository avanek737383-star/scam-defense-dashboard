#!/usr/bin/env python3
"""Fail-safe for the Scam Defense Dashboard FAH gate (Dan, Dec 22 2026).

Runs every minute from scam-defense-fah-failsafe.timer. If the dashboard
paused FAH folding for a call and the 5-minute idle deadline has passed,
unload the persona model and resume folding — even if the dashboard
process itself is dead. Mirrors the AI File Indexer fail-safe pattern.
"""
import json
import subprocess
import urllib.request
from pathlib import Path

STATE = Path(__file__).parent.parent / "data" / "fah-gate-state.json"
OLLAMA = "http://127.0.0.1:11434/api/chat"
MODEL = "llama3.2:3b-instruct-q3_K_M"


def main():
    try:
        state = json.loads(STATE.read_text(encoding="utf-8"))
    except Exception:
        print("scam fah failsafe: no gate state")
        return
    import time
    if state.get("paused_by_us") and state.get("deadline") and time.time() * 1000 >= state["deadline"]:
        try:
            body = json.dumps({"model": MODEL, "messages": [], "keep_alive": 0}).encode()
            urllib.request.urlopen(urllib.request.Request(
                OLLAMA, data=body, headers={"Content-Type": "application/json"}), timeout=15)
        except Exception:
            pass
        subprocess.run(["fahctl", "fold"], capture_output=True, timeout=15)
        STATE.write_text(json.dumps({"paused_by_us": False, "deadline": 0}), encoding="utf-8")
        print("scam fah failsafe: idle deadline passed, model unloaded, folding resumed")
    else:
        print("scam fah failsafe: nothing to resume")


if __name__ == "__main__":
    main()
