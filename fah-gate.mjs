// FAH yield gate (Dan, Dec 22 2026), same pattern as the AI File Indexer:
// call/model activity pauses Dan FAH GPU folding so the persona model gets
// the GTX 1050; after FAH_IDLE_SECONDS (default 300) with no call activity
// the model unloads and folding resumes. Only folding this gate paused is
// resumed — a manual pause is never claimed. A systemd fail-safe timer
// (deploy/fah_failsafe.py) resumes even if this process dies.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
const run = promisify(execFile);
export class FahGate {
  constructor({ enabled, idleSeconds, stateFile, fahctl, onIdleUnload, log = console.log } = {}) {
    this.enabled = enabled ?? (process.env.FAH_GATE === '1');
    this.idleSeconds = idleSeconds ?? Number(process.env.FAH_IDLE_SECONDS || 300);
    this.stateFile = stateFile || process.env.FAH_GATE_STATE || null;
    this.fahctl = fahctl || (async (...args) => (await run('fahctl', args, { timeout: 15000 })).stdout);
    this.onIdleUnload = onIdleUnload || (async () => {});
    this.log = log;
    this.pausedByUs = false;
    this.deadline = 0;
    this.active = false; // a call/trial is holding the GPU right now
    this.released = true;
    this.timer = null;
    this.holdTimer = null;
    if (this.stateFile) {
      try {
        const s = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        if (s.paused_by_us) { this.pausedByUs = true; this.deadline = Number(s.deadline) || 0; }
      } catch {}
    }
  }
  save() {
    if (!this.stateFile) return;
    try { writeFileSync(this.stateFile, JSON.stringify({ paused_by_us: this.pausedByUs, deadline: this.deadline })); } catch {}
  }
  async fahPaused() {
    try { return Boolean(JSON.parse(await this.fahctl('state')).groups[''].config.paused); }
    catch { return null; }
  }
  // Call/model activity: pause folding (claiming it only if it was folding),
  // hold the GPU, and push the idle deadline out.
  async activity() {
    if (!this.enabled) return;
    this.active = true;
    this.released = false;
    this.deadline = Date.now() + this.idleSeconds * 1000;
    const paused = await this.fahPaused();
    if (paused === false) {
      await this.fahctl('pause').catch(() => {});
      if (!this.pausedByUs) this.log('FAH gate: folding paused for call/model activity');
      this.pausedByUs = true;
    }
    this.save();
    this.arm();
    this.armHold();
  }
  // Activity ended (call over / trial done): start the idle countdown.
  // Auto-reset after call: no start/stop control, the gate just counts down.
  release() {
    // Idempotent: the server expiry tick calls release() every minute;
    // only the first release after activity starts the idle countdown.
    if (!this.enabled || this.released) return;
    this.released = true;
    this.active = false;
    this.deadline = Date.now() + this.idleSeconds * 1000;
    this.save();
    this.arm();
  }
  arm() {
    clearTimeout(this.timer);
    if (!this.pausedByUs || !this.deadline) return;
    const wait = Math.max(0, this.deadline - Date.now());
    this.timer = setTimeout(() => { void this.idleExpire(); }, wait);
    this.timer.unref?.();
  }
  // While a call holds the GPU, re-check folding: another gate (the AI File
  // Indexer) may resume folding it paused itself; re-pause and claim it so
  // FAH never competes with a live call for more than one check interval.
  armHold() {
    clearInterval(this.holdTimer);
    if (!this.enabled) return;
    this.holdTimer = setInterval(async () => {
      if (!this.active) { clearInterval(this.holdTimer); return; }
      if ((await this.fahPaused()) === false) {
        await this.fahctl('pause').catch(() => {});
        this.pausedByUs = true;
        this.deadline = Date.now() + this.idleSeconds * 1000;
        this.save();
        this.log('FAH gate: folding resumed externally during call; paused again');
      }
    }, 30000);
    this.holdTimer.unref?.();
  }
  async idleExpire() {
    if (this.active) { this.deadline = Date.now() + this.idleSeconds * 1000; this.save(); this.arm(); return; }
    if (!this.pausedByUs) return;
    await this.onIdleUnload().catch(() => {});
    await this.fahctl('fold').catch(() => {});
    this.pausedByUs = false;
    this.deadline = 0;
    this.save();
    this.log('FAH gate: model unloaded, folding resumed after idle');
  }
  // Service shutdown: never leave folding paused behind us.
  async shutdown() {
    clearTimeout(this.timer); clearInterval(this.holdTimer);
    if (!this.enabled || !this.pausedByUs) return;
    await this.onIdleUnload().catch(() => {});
    await this.fahctl('fold').catch(() => {});
    this.pausedByUs = false; this.deadline = 0; this.save();
  }
  status() {
    return { enabled: this.enabled, pausedByUs: this.pausedByUs, active: this.active,
      resumeInSeconds: this.pausedByUs && this.deadline ? Math.max(0, Math.round((this.deadline - Date.now()) / 1000)) : null };
  }
}
