# Scam Defense Dashboard: What We Have Worked On & Where We Are Going

*Last updated: October 27, 2026*

---

## 1. Project Overview & Architecture

### What This System Is
The **Scam Defense Dashboard** is a private, supervised telephone counter-scamming platform. It deploys an AI persona called **"Arthur"** to answer or call suspected scammers (such as tech support or refund scammers) and keep them engaged in realistic, harmless dialogue—wasting their time and collecting behavioral insights while keeping personal details secure.

### Core Architecture & Philosophy
- **100% On-Device AI & Privacy First:**
  - **Dialogue Generation:** Local Apple Foundation Models via `fm serve` (`http://127.0.0.1:1976/v1`). No cloud LLMs or third-party inference APIs.
  - **Speech-to-Text (STT):** Local `whisper-cli` running the `ggml-base.en.bin` model (~450 ms transcription latency).
  - **Text-to-Speech (TTS):** Native macOS `say` using the British **Daniel** voice, transcoded via `ffmpeg` to 8 kHz mu-law audio.
  - **Zero Call Retention:** Audio and transcripts are transient in memory; persistent call recording is intentionally disabled by default.
- **Operator Supervision:**
  - Real-time web dashboard for live monitoring.
  - **Take Over:** Instantly silences the AI and routes the operator's microphone directly into the Twilio call stream.
  - **Pause / Resume AI:** Gives the operator manual pacing control.
  - **Emergency Stop:** Immediately attempts to terminate all active Twilio calls and blocks new calls.
- **Networking & Infrastructure:**
  - **Telephony:** Twilio Voice API + Bidirectional Media Streams over WebSocket.
  - **Secure Ingress / Egress:** Private operator UI is restricted to Tailnet-only access via Tailscale Serve (`https://the-macsimal-computing-experience.taile72a68.ts.net:10000/`) or local (`http://127.0.0.1:8787/`). Twilio webhooks and media streams use signed public ingress via Tailscale Funnel on port 443 pointing to the Twilio listener at `http://127.0.0.1:8788`.
  - **Private Web UI:** Tailscale Serve (`https://the-macsimal-computing-experience.taile72a68.ts.net:10000/`) or local (`http://127.0.0.1:8787/`).

---

## 2. File & Directory Layout

- **Project Root:** `/Users/avanek/Documents/Scam-Defense-Dashboard`
- **Desktop Launcher Symlink:** `/Users/avanek/Desktop/Scam Defense Dashboard.app` -> points to the project folder.
- **Key Files:**
  - `server.mjs`: HTTP API, Twilio signed webhook handlers, WebSocket media router, model lifecycle.
  - `audio.mjs`: Audio codecs (mu-law/PCM/WAV), endpoint detection, Whisper STT, Apple FM dialogue, Daniel TTS.
  - `voice-session.mjs`: Call turn state machine, interruptions, operator takeover, thinking cues.
  - `launch-dashboard.command`: Foreground launcher that starts the server, configures Tailscale Serve (tailnet-only), and opens the UI.
  - `STOP-DASHBOARD.command`: Backup shutdown script that cleans up processes and releases Tailscale routes.
  - `Login details.txt`: Local login credentials for the operator dashboard.
  - `.env`: Mode-600 environment configuration (Twilio Account SID, Auth Token, phone numbers, URLs).
  - `data/state.json`: Audit event log and authorized test cases.
  - `tests/`: Automated test suite (codec tests, session behavior, mocked Twilio integration).

---

## 3. What We Have Worked On (Progress & Milestones)

### Phase 1: Environment & Engine Integration
- Integrated local Apple Foundation Models (`fm serve`) with custom system prompts for the "Arthur" recipient persona.
- Replaced cloud speech dependencies with local `whisper-cli` and macOS Daniel TTS.
- Implemented bidirectional mu-law 8 kHz audio streaming compatible with Twilio Media Streams.

### Phase 2: Live Call Findings & Bug Fixes (October 11, 2026)
During live self-test calls to Google Voice, TextNow, and personal lines, several critical real-world edge cases were discovered and resolved:
1. **WSS Handshake Validation:**
   - *Problem:* Twilio returned error `31920` (WebSocket handshake failure) due to signature calculation differences over WSS.
   - *Fix:* Added multi-scheme signature validation supporting HTTPS/WSS and trailing-slash URL variants.
2. **Initial Dead Air / Greeting Lag:**
   - *Problem:* Callers answered but heard 2–3 seconds of silence while Daniel rendered the greeting.
   - *Fix:* Arthur's initial greeting (*"Hello, this is Arthur. Who's calling?"*) is now pre-synthesized before dialing and cached in memory for instant delivery on connect.
3. **Turn Latency & Thinking Cue:**
   - *Problem:* Apple FM inference takes ~2.5–3.8 seconds, creating an awkward pause after the caller finishes speaking.
   - *Fix:* Added an interim 1-second thinking cue (*"Hmm."*). If Apple takes more than 1 second to respond, Arthur emits a soft audible cue, letting the caller know he is processing. If the caller interrupts, the cue and pending reply are instantly cleared.
4. **Voicemail Loop Prevention:**
   - *Problem:* When a call reached voicemail, Arthur attempted to converse with the automated greeting.
   - *Fix:* Added regex-based voicemail greeting detection (`isVoicemailGreeting`). When detected, the call is automatically hung up immediately.
5. **Endpoint Sensitivity Tuning:**
   - *Problem:* Line static and breathing triggered false caller turns or interrupted Arthur prematurely.
   - *Fix:* Raised voice endpoint threshold to 900 RMS and required sustained energy (>1800 RMS for 160 ms) before triggering an AI interrupt.
6. **Scripted Clarifications & Guardrails:**
   - *Problem:* Direct questions like "Are you an AI?" or Apple safety refusals caused awkward role breaks (e.g. "I am a virtual character").
   - *Fix:* Added deterministic overrides for AI identity questions, banking info requests, and common tech support phrases ("virus", "computer problem", "Microsoft").

### Phase 3: Live Verification & Call Logging (October 27, 2026)
- **Successful Live Phone Test with Arthur:** Placed a live test call to the operator's personal line (`[REDACTED-PHONE]`). Verified greeting delivery, conversational turn-taking, and the 1-second interruptible `"Hmm."` thinking cue.
- **Transcript:** Arthur successfully engaged with the simulated Microsoft support persona over multiple turns, asking clarifying questions ("What makes you think there is a problem?", "Where are you seeing the flashing?", "What corner are you referring to?").
- **Automatic Call Logging & Recording:** Implemented persistent call logs and dual-channel Twilio recording. Saved to `data/calls/` as JSON summaries with turn timestamps and role labels.
- **Inbound Call Handling:** Supported inbound calls to the Twilio number (`[REDACTED-PHONE]`). Arthur automatically answers incoming callbacks from scammers with live monitoring and operator controls.
- **Voicemail Callback Messages:** When a carrier voicemail is detected, Arthur speaks a realistic callback message leaving reference number `737113` and our Twilio number `[REDACTED-PHONE]`, then hangs up to bait callbacks.
- **Big Touch Keypad for Phone Entry:** Added an on-screen touch dialpad (1-9, 0, +, ⌫) for easy finger-tapping on mobile, with an empty default input.
- **Auto-Listen & Dial Ringback Audio:** Clicking "Call" now automatically engages live listening and plays an authentic telephone ringback tone (440Hz + 480Hz) while the remote party is ringing.
- **IVR Menu Bypass & Keypad:** Added automatic DTMF tone generation for phone menus (e.g. "press 1") and an interactive 12-key on-screen keypad.
- **Case Management:** Added individual case deletion (`✕`) in the dashboard.
- **Listen-First Outbound Behavior:** Arthur now listens first when the called party answers (instead of talking over the other party/voicemail). He waits for their speech; if there is 3.5s of dead silence, he delivers his greeting.
- **Empty Phone Input & Autofill Blocker:** Explicitly cleared the phone input and blocked iOS Safari mobile number autofill so the box starts completely blank.
- **Dashboard Call Lifecycle Updates:** Fixed status clearing so "Call placed" no longer sticks when a call ends, cleanly resetting the controls and status pill.
- **Verification Status:** Live telephone integration is **CONFIRMED WORKING**. All 16 automated tests pass.

---

## 4. Current State: Why It Still Needs Testing

While all 16 automated tests and synthetic benchmarks pass, **the newest updates (pre-cached greeting, 1s "Hmm." thinking cue, tuned endpointing, and voicemail detection) have not yet been evaluated in a real telephone call**.

Before deploying this against live scammers, we need to confirm:
- [ ] Does Arthur deliver the greeting immediately upon line connection without clipping?
- [ ] Does the "Hmm." cue feel natural and avoid talking over the caller?
- [ ] Is Whisper transcribing telephone-grade audio accurately?
- [ ] Does human takeover seamlessly switch to the operator mic without audio lag or echo?
- [ ] Does the call terminate cleanly on Twilio when "End call" is clicked?

---

## 5. Where We Are Going (Roadmap & Next Steps)

### Step 1: In-Browser Local Voice Trial
- Run `launch-dashboard.command` or open `Scam Defense Dashboard.app`.
- Sign in to `http://127.0.0.1:8787/`.
- Use the **Local voice test** tool to speak into the Mac's microphone and verify:
  - Audio transcription accuracy.
  - Arthur's response phrasing and tone.
  - Round-trip response time.

### Step 2: Controlled Live Self-Test Call
Place a live outbound call to one of the authorized self-test numbers stored in `data/state.json`:
- **Personal phone self-test:** `[REDACTED-PHONE]`
- **TextNow self-test:** `[REDACTED-PHONE]`
- **Google Voice self-test:** `[REDACTED-PHONE]`
- *Observation checklist:*
  - Verify instant greeting playback.
  - Speak a typical scammer opening: *"This is Microsoft tech support, your computer has a virus."*
  - Verify Arthur's response: *"How did you find that out?"*
  - Test interruption: Speak over Arthur while he is speaking to verify audio cut-off.
  - Test operator takeover: Click **Take over**, speak through the Mac mic, verify audio arrives on the phone.
  - Test call termination: Click **End call** and verify the carrier drops immediately.

### Step 3: Persona & Dialogue Enhancements
- Expand Arthur's stalling playbook (feigning slow typing, looking for glasses, pretending to reboot Windows).
- Add configurable delay timers to prolong engagement.
- Improve handling of complex multi-turn scam scripts (remote desktop software prompts like AnyDesk / TeamViewer).

### Step 4: Long-Term Enhancements (Optional)
- Add optional encrypted local call recording/transcription for audit and evidence preservation (subject to consent/legal requirements).
- Add SMS alert or webhook notifications when a call finishes.

---

## 5. Recent Telephony & Mobile UX Updates (October 27, 2026)
1. **Screen Wake Lock API (`navigator.wakeLock`):**
   - Implemented native Screen Wake Lock across iOS Safari (16.4+), macOS Safari, and Chrome.
   - Automatically requests screen wake lock upon authentication and user interactions.
   - Re-acquires the lock on `visibilitychange` when returning to the tab.
   - Added interactive `☀️ Screen Kept Awake` / `🌙 Screen Normal` header toggle button.
2. **Voicemail Beep Tone & Audio Duration Fix:**
   - Engineered `detectBeep(bytes)` in `audio.mjs` using autocorrelation and zero-crossing frequency estimation (targeting standard 750–1400 Hz pure voicemail beeps with harmonic rejection).
   - Tuned silence threshold to 4.2 seconds (33,600 samples) to avoid cutting in during mid-sentence pauses in carrier greetings.
   - Replaced hardcoded 6.5s delay with exact dynamic audio duration (`Math.ceil((audio.length / 8000) * 1000) + 1500`), ensuring Arthur completes the entire 13.9-second callback message without being cut off.
   - Broadcast synthesized voicemail audio and DTMF tones to the operator's live monitor track (`track: 'ai'`).
3. **Streamlined UI & Direct Access:**
   - Eliminated manual username/password login barrier; root requests auto-issue authenticated sessions.
   - Removed clutter controls (*Listen Live*, *Take over*, *Pause AI*, *Resume AI*) in favor of automatic live listening and a prominent full-width *End call* button.
   - Enlarged phone numbers under **Case Log** to 22px bold monospace lime green, and upgraded "Call" action buttons to large 48px touch targets for mobile thumbs.
   - Configured `launch-dashboard.command` not to open a local browser window upon startup, and configured Terminal tabbing (`AppleWindowTabbingMode`) so launching from the desktop app opens directly in a new Terminal tab.
4. **Outbound Dead-Air Turn-Taking Collision Fix:**
   - `onFirstSpeech` now triggers on initial voice energy (`voiced || energy >= threshold`) instead of waiting for a completed utterance, immediately clearing `c.greetingTimer`.
   - Outbound dead-air greeting fallback extended to 6.0 seconds. Arthur will never start speaking while the remote caller is talking (`this.detector.talking`).

---

## 6. Telephony Ingress & Form Usability Fixes (October 28, 2026)
1. **Tailscale Funnel Restoration for Twilio Ingress:**
   - Re-enabled `tailscale funnel --bg --https=443 http://127.0.0.1:8788` in `launch-dashboard.command`. Twilio is an external cloud telephony service and requires a publicly reachable signed webhook/media ingress.
   - Without Funnel, Twilio could not fetch TwiML call instructions or connect media streams, causing outbound calls to stall at `queued` / `Connecting` indefinitely.
   - The private operator dashboard remains securely isolated on port 8787 (Tailnet-only serve on port 10000).
2. **Robust Phone Number Sanitization & E.164 Error Resolution:**
   - Introduced `normalizePhoneNumber(raw)` across both server and client.
   - Strips Unicode non-breaking spaces (`\u00A0`), en-dashes (`–`), em-dashes (`—`), zero-width spaces, punctuation, `tel:` prefixes, and formatted parentheses.
   - Automatically canonicalizes 10-digit North American numbers to `+1XXXXXXXXXX` and preserves valid E.164 international numbers.
   - Replaced generic error with clear, human-friendly guidance.
3. **Removed Redundant On-Screen Dialpad:**
   - Removed the 12-key `.numpad-grid` from the case confirmation form. On desktop/tablet, physical keyboards are used, and on mobile, tapping the input natively triggers the numeric keyboard.
   - Preserved the in-call DTMF keypad under active calls for interactive phone menus.
4. **Enhanced Call Lifecycle Status:**
   - Added user-facing status transitions: `⏳ Queued with carrier…`, `📞 Initiating call…`, `🔔 Ringing remote party…`, and `🟢 Connected & listening`.
5. **Web Audio Jitter Buffer & Glitch Free Playback:**
   - Fixed choppy, incomprehensible audio caused by scheduling individual 20ms mu-law packets on the Web Audio timeline.
   - Batch incoming 160-byte caller frames into smooth 80ms chunks and implemented continuous gapless scheduling with a 60ms lead jitter buffer (`t = playTimes[track]`, re-syncing on underflow).
   - Completely eliminated the 50 Hz micro-gap chopper effect, restoring clean, natural voice playback for operator listening.
6. **Inactive / Dropped Carrier Number Detection:**
   - When a call ends in under 2 seconds without an audio turn (such as the Google Voice suspected spam number), the status callback now detects immediate carrier termination.
   - Replaced silent drops with an informative alert: `⚠️ Line disconnected immediately by remote carrier (inactive or shut down number)`.
7. **Outbound Greeting Fallback Fix:**
   - Fixed `onFirstSpeech` so brief carrier line clicks/connect noise do not prematurely cancel `c.greetingTimer`.
   - Arthur now delivers his greeting after 3.5s of dead air if no remote speech utterance was recognized, ensuring he never sits in silence.

---

## 7. IVR Menu Automation, DTMF Keyboard Overrides & Echo Barge-In Protection (October 28, 2026 - Late Session)
1. **Full Mailbox & Comprehensive IVR Digit Detection:**
   - Expanded `detectIvrMenu(text)` in `audio.mjs` to recognize all digits (`0`–`9`, `*`, `#`) and spoken number words (`one` through `nine`, `zero`, `star`, `pound`).
   - Automatically handles IVR instructions such as *"mailbox is full. press 5"*, *"to leave a numeric page press five"*, *"for support press 1"*, etc.
   - Re-ordered turn processing in `voice-session.mjs` to check `detectIvrMenu` *before* passive voicemail greeting detection. If a menu prompt instructs to press a digit, Arthur hits that DTMF tone immediately rather than waiting for a beep.
   - When a remote carrier disconnects because a mailbox is full, the call log and status pill explicitly record: `Remote mailbox is full (Xs)`.
2. **Keyboard DTMF Shortcuts & Operator Override:**
   - In `public/app.js`, bound physical keyboard keys `0`–`9`, `*`, and `#` to the in-call DTMF dialer when an active call is running (bypassed if typing in a text field).
   - Added active visual pulse styling (`.dtmf-active`) to highlight the on-screen keypad button when pressed.
   - Added standard 400ms inter-digit post-delay to `sendDtmf` to ensure remote telecom switches register in-band DTMF audio cleanly.
3. **PSTN Echo Barging & Arthur Voice Cut-off Elimination:**
   - Root cause analysis: Arthur's voice cutting off after a "fragment" on `+16467145615` was caused by PSTN hybrid reflection / acoustic echo bouncing Arthur's own voice back into the inbound track above the generic 1800 RMS threshold, falsely triggering `this.interrupt()`.
   - Separated interruption logic for `this.busy` (in-flight LLM/TTS generation) vs `this.playing` (active audio playback):
     - `this.busy`: Continues using 8 frames at 1800 RMS to prevent stale replies when a caller speaks while Arthur is thinking.
     - `this.playing`: Added an 800ms grace period at speech onset so connection clicks and initial hybrid echo reflection cannot clip Arthur's words.
     - Required sustained voiced speech (`voiced && energy >= 3000`) for 14 frames (~280ms) to trigger a true barge-in while Arthur is speaking, ignoring line reflection and unvoiced background noise.
   - Greeting retry protection: If Arthur is interrupted within 2 seconds of speaking, phantom assistant entries are removed from history so Arthur can cleanly re-prompt or resume if dead air follows.
4. **Automated Testing Suite:**
   - Added unit test verifying `detectIvrMenu` correctly parses prompts including full mailboxes and numeric page requests.
   - Added unit test verifying AI playback is immune to low-level echo/transients while preserving genuine high-energy barge-in.
   - All 18 unit tests passing (18/18).

---

## 8. Persona Realism, Circus Wagon UI, Voicemail Callback Number & Audio Pipeline Fixes (October 28, 2026 - Night Session)
1. **Arthur Victim/Customer Persona Enforcement:**
   - Addressed regression identified during live tests where Arthur responded to vague caller prompts like "you" by slipping into a support agent role (*"I'm here to help you understand what happened with your account"*).
   - Reinforced system persona instructions and prompt few-shot demonstrations: Arthur is strictly the recipient/customer/victim seeking answers about a suspicious charge or computer alert. Arthur is never support, never a technician, and never offers help.
   - Implemented an automated guardrail in `reply()` to detect and reject support agent phrases, falling back to realistic confused-victim clarifications (*"I'm a little confused. I got a notice about a charge on my account—can you tell me what that is for?"*).
2. **Dynamic Opening Greetings:**
   - Expanded Arthur's opening greetings from a single static line into a pre-synthesized pool of 5 natural, conversational opening phrases (`GREETINGS`). Outbound calls now dynamically vary the opening line while maintaining zero synthesis latency via in-memory caching.
3. **Voicemail Callback Number & Prompt-End Timeout:**
   - Updated Arthur's carrier voicemail message to leave the Google Voice monitoring number `[REDACTED-PHONE]` (`[REDACTED-PHONE]`) instead of the Twilio number, enabling do-not-disturb voicemail screening.
   - Shortened voicemail silence detection from 20s to 4s (and 1.2s post-prompt silence). If a carrier tone is not detected, Arthur automatically speaks the callback message before the carrier disconnects rather than hanging up without leaving a message.
4. **Monitor Audio Cut-Off Bug Resolved:**
   - Identified root cause of Arthur's voice cutting out abruptly in the dashboard monitor: `flushAudio()` in `public/app.js` contained a stale check `else if (t - now > 0.6) clearAudio(track)`. Because server TTS emits whole phrases rapidly, queuing >0.6s of Web Audio buffers prematurely cancelled active playback nodes.
   - Removed aggressive buffer clearing, allowing sequential Web Audio buffers to queue seamlessly with a 50ms lead time.
5. **Circus Wagon Case Carousel & Layout Redesign:**
   - Implemented a swipeable "circus wagon" horizontal carousel at the top of the dashboard with snap scrolling, prev/next arrows (`‹` / `›`), and active case indicator (`1 of N`).
   - Bound physical keyboard key `1` to instantly call the currently selected wagon case when no call is active (preserving DTMF 1 while in call), alongside ArrowLeft/ArrowRight case navigation.
   - Placed Live Control directly underneath the Case Wagon.
   - Relocated "Confirm a case" to the bottom of the page across both desktop and mobile, and made the "Context" field optional.
6. **Robust Input Sanitization & Disconnected Intercept Aesthetics:**
   - Enhanced `normalizePhoneNumber` across client and server to accept dotted phone formats (e.g. `983.220.2438.`), hyphens, parentheses, spaces, leading 1, and Unicode bidirectional control characters (`\u202A`–`\u202E`, `\u2066`–`\u2069`).
   - When a number is disconnected or out of service, Live Control retains an active "Carrier Intercept" state while the carrier announcement is spoken, transitioning smoothly to completed when audio ends. Immediate ringback feedback is triggered on call initiation.
7. **Test Suite Expansion:**
   - Added unit tests for dotted/unicode phone normalization, persona guardrail rejection, and dynamic greeting availability. All 21 tests passing (21/21).

---

## 9. Quick Reference & Commands

| Action | Command / Location |
| :--- | :--- |
| **Launch Dashboard** | Double-click `Scam Defense Dashboard.app` on Desktop, or run `./launch-dashboard.command` |
| **Stop Dashboard** | Press `Control+C` in the running Terminal, or run `./STOP-DASHBOARD.command` |
| **Run Unit Tests** | `node --test tests/voice.test.mjs tests/server.test.mjs` |
| **Run STT/LLM/TTS Test** | `node tests/local-loop.mjs` |
| **Check Apple FM Service** | `curl -s http://127.0.0.1:1976/v1/models` |
| **Local Web UI** | `http://127.0.0.1:8787/` (Credentials in `Login details.txt`) |
| **Tailscale Ingress Base** | `https://the-macsimal-computing-experience.taile72a68.ts.net` |

## October 29 2026 fix list and verification

Implemented the fixes from MoreFixingScamDashboard.docx with ChatGPT Codex, using saved call transcripts to inspect early greeting and farewell behavior. Confirmed caller speech cancels the outbound greeting even while recognition is pending; brief line clicks do not cancel it permanently. The quiet-line fallback is 6.5 seconds and turn endpointing waits for 1.6 seconds of silence. Playback echo protection now takes priority over generation state, including thinking cues; low-volume echo is excluded from recognition while playing. Marks use unique serial names and cleared playback cannot acknowledge later speech. Goodbye ends on carrier playback acknowledgment and blocks further conversational turns. One silence check-in occurs 12 seconds after playback per caller turn. A missing acknowledgment times out visibly.

Voicemail now tracks the prompt continuously during recognition. A sustained 160 ms beep plus 300 ms of quiet, or 3.5 seconds of continuous quiet, opens the gate; the former unconditional four-second cutoff was removed. After 30 seconds without a prompt ending, the call ends without a message. Full-mailbox detection takes priority over IVR menu handling. Callback messages use the same outgoing media/mark path as other speech and end after playback acknowledgment. Operator termination includes status and reason, is idempotent during concurrent requests, and cancels voicemail waits.

Mobile has a swipe-only circular carousel with no arrows or position counter. Desktop has the active-case list and no carousel or hidden carousel shortcuts. Both read the same case ordering. Polling no longer calls scrollIntoView or rebuilds unchanged lists; selected cards and typed form text persist. Long notes and links wrap, mobile cards have fixed height with clipped previews and complete text in the case log, and the recycle bin is hidden on mobile while deletion still archives cases. Visible Twilio connection settings, Live Control keypad and duplicate End call were removed. Emergency stop is larger and plays a local three-note hangup tone after successful termination. Keyboard DTMF during a call remains available. Monitor sockets reconnect and restore transcript snapshots. Mobile monitoring retains at most five seconds of recent queued audio while suspended. Removed misleading static recording-off labels; the existing ENABLE_RECORDING=true configuration was preserved.

Verification: all 32 audio/server checks passed with mocked Twilio, plus the optional Chromium suite passed with real native touch input, both edge wrap directions, identical case ordering, mobile widths 320/390/768, desktop controls, long-link wrapping, a full polling interval while entering a case, monitor reconnection, buffered audio recovery and successful hangup-tone triggering. The server integration test confirms AI payloads are sent on the correct remote stream and the matching returned mark reaches the monitor as completed playback. These checks cannot establish that a human hears Arthur on a live remote phone. No new phone calls were placed.

The actual Desktop app was launched successfully after the changes. Existing production state contains 11 active cases and 5 inactive cases, with no active call at the smoke check; credentials and saved cases were preserved. App left running for the user. Source backup: backups/20261029-154015-before-fix-list. Project remains in progress pending live-call verification of remote audibility, complete monitor speech, voicemail timing and interruption behavior. README now describes the current controls and retained transcript storage. The portfolio's existing project entry was updated (no duplicate project), marked In Progress with ChatGPT Codex attribution and the live-call retest limitation. Four maintenance tasks and the search index were updated, the maintenance total was recounted as 367 top-level tasks, and commit 8726f3c was pushed successfully to origin/master in avanek737383-star/andrew-van-ek-portfolio. Remote working tree was clean afterward. The user began live testing; do not restart or stop the running dashboard while awaiting feedback.

## October 29 2026 second fix pass from ToFixSCC

Implemented the second testing list with ChatGPT Codex. The mobile duplicate Case Log and recycle-bin grid are hidden, and Recent activity is hidden on desktop and mobile. Save case now uses the returned case ID to select the new card through the queued refresh, blurs the form and deliberately scrolls to the top only on successful save. Archive notifications include Undo, which restores the case through the existing API and selects it. At least 16 px form text prevents iPhone field-focus enlargement without disabling pinch zoom; minmax grid columns, viewport-fit and document overflow containment prevent unintended page-wide horizontal scrolling. Replaced edge-touch wrapping with duplicate end cards, native scrolling/snap and recentering after settlement. The clones are inert and hidden from accessibility; real cards retain exactly the shared active-case ordering. No visible carousel controls or carousel keyboard shortcuts exist on desktop.

The former Emergency stop is now Hang up call. POST /api/hangup ends active calls without setting a persistent stop flag; /api/emergency-stop remains a compatible alias for older clients. The Resume button is removed, and an old saved stop flag is migrated to false at startup. Concurrent hangup requests are guarded and the next call can be placed after completion. Call status updates use call-state.mjs: a delayed REST result or queued/ringing callback cannot overwrite a connected stream, and stale callback sequence numbers are ignored. The UI distinguishes connected carrier state from opening live audio rather than showing a bare Connecting label during an answered call.

Reviewed existing two-channel carrier recordings with read-only API requests; no new calls were initiated. The voicemail recording for the 20:03 UTC call showed a narrow tone around recording seconds 1.7–2.0 followed by Arthur stopping at about 2.1 seconds. A later prompt resumed around 29.4 seconds while his callback began around 30.4 seconds. Offline replay confirmed that the quiet gate had opened at 28.8 seconds but was no longer ready at that original playback time. Narrow-band energy concentration now distinguishes pure beeps from harmonic speech, and confirmed tones cannot trigger barge-in or enter recognition. The fixed callback message is cached before dialing, avoiding synthesis delays in the prompt window. A canPlay guard rechecks readiness immediately before sending media; a blocked message sends neither audio nor a false transcript. The voicemail handler prepares audio before its prompt wait and will continue waiting if readiness is lost. A 300 ms network tail follows acknowledged final speech before hangup. The existing single Are you still there reminder remains.

Validation: all 37 audio/server tests passed, including beep protection, resumed speech during synthesis, callback ordering, old-stop migration and hangup followed by redial. The Chromium suite passed repeated native touch loops in both directions, Save/new-case selection, Undo, a real polling interval while typing, focus sizing, viewport widths 320/390/768/980, desktop/mobile visibility, connected state and hangup/redial. WebKit 26 passed the same workflow, exercising its native scroll/snap path in an iPhone-sized viewport (the WebKit automation protocol does not offer a touch-drag API). This is not a physical-iPhone test. The installed Chrome application closed automation connections during a long check; the matching Playwright Chromium headless shell passed. Test browsers are available under /tmp/scam-chromium-shell and /tmp/scam-webkit-manual if retained by the OS. QA screenshots are under /tmp/scam-scc-qa.

Source backup is backups/20261029-180223-before-ToFixSCC; state-before-start.json is mode 600. The actual Desktop launcher started the updated server, and a read-only smoke check showed 10 active cases, 11 inactive cases, configured telephony and speech, no active call and stopped=false. Existing credentials, recording configuration and cases were preserved. The app is left running. Existing portfolio project notes remain In Progress and now include this second pass, ChatGPT Codex credit and pending fresh live-call audio verification. Added two maintenance tasks, rebuilt the search index and pushed commit 92bd54b to origin/master; the remote working tree was clean afterward. No duplicate project entry was created. Do not infer confirmed human audibility from a carrier playback acknowledgment.

## October 29 2026 call bank PDF follow-up

Implemented the next round with ChatGPT Codex from call bank to improve.pdf. The user explicitly stopped the app before this pass; no user call was interrupted and no new telephone call or number purchase was initiated. Backup: backups/20261029-192608-before-call-bank-pdf, including a mode-600 state-before-start.json. Production state was preserved with 11 active cases and 12 inactive cases.

Added call-profile.mjs. Plain-language case context is required, URLs are rejected, and PATCH /api/cases/:id supports editing existing context without deleting a case. Existing incomplete or link-based cases are preserved and the UI opens Edit context before attempting a call. Preflight validates context, chooses an installed older-character voice/name/rate and a topical opening, and synthesizes greeting, thinking cue and contextual voicemail before dialing. Five installed profiles use Daniel and Grandpa/Grandma US/UK voices. The next call to a number avoids its previous voice and opening template. Voice/rate/text form the bounded 96-entry synthesis-cache key. A plain hello uses the prepared context greeting; repeated hellos get a short topical follow-up instead of the old identical billing opener. Every model turn receives case context. Who are you uses the selected name, explicit AI identity is answered honestly, internal foundation/system-model descriptions and prize-to-billing drift use a contextual fallback, and unrelated fabricated reference numbers are avoided. The model remains tool-free and its safety settings are unchanged. Call summaries now retain profile metadata for diagnosis.

Personal greetings that say they are busy/in a meeting and will call back are possible voicemail. They require a confirmed beep before a callback; without a tone the assistant returns to listening after the wait rather than inventing a farewell or ending arbitrarily. Generated goodbyes cannot end a call unless the caller actually ends the conversation. Thinking cues and voicemail use the same selected voice and character name.

Unified current status, voice/name, Enable / test sound and the expandable Live transcript above the mobile carousel, while desktop retains the saved-case list. Replaced Step 01 with Add a case and added Edit context, required prose input and URL validation. User-gesture audio unlocking starts a small source in the click handler and requests playback session routing where supported; a short test tone and explicit audio-health feedback distinguish blocked, waiting and receiving states. Monitor-audio.mjs paces AI output at 8 kHz using absolute monotonic deadlines, correcting delayed ticks instead of accumulating drift. Clearable queues preserve byte order; closing after naturally acknowledged playback does not redundantly clear the remaining monitor tail, and close is idempotent.

API snapshots and call events carry revisions and canonical carrier status separately from activity text. Stale HTTP responses cannot overwrite newer connected/speaking events or revive an ended call. Preparing context/voice is shown separately from dialing; synthetic ringback starts only on the actual ringing phase and stops on connected/audio events. Save submissions are guarded against duplication; the intentional top jump occurs only if no wheel/touch/pointer/keyboard navigation intervened while the request was pending. Fixed-height transcript output and overflow anchoring avoid content-driven jumps.

Validation: 49 audio/server checks passed, including required context, URL rejection, legacy context editing, prize openings and fallbacks, truthful identity, voice rotation, selected-voice propagation, model context, personal voicemail, paced media, drift correction, monitor-tail preservation, stale call state and hangup/redial. Both Chromium 143 and WebKit 26 passed workflow tests covering native Chromium touch loops / WebKit scroll-snap loops, widths 320/390/768/980, required context and link validation, editing, an intentionally delayed save followed by navigation, Undo and connected-state ordering. Both also passed a complete local mocked-carrier Media Stream → server → real browser monitor WebSocket → non-silent Web Audio graph test. Browser health text and a transcript were not treated as proof of sound: the output analyser sampled a real decoded synthesized signal. No real carrier calls were made. The local Apple model also answered a synthetic PCH prize/processing-fee turn on topic; Daniel, Grandpa (US) and Grandma (US) all produced valid local speech audio.

These checks cannot establish physical iPhone speaker/volume/routing behavior or human remote audibility; those remain live-test items. The actual Desktop app was launched and passed read-only WebKit checks on desktop and mobile. Smoke state showed 11 active cases, 12 inactive cases, no active calls and ready speech/telephony. The app is left running. Existing portfolio project notes remain In Progress and now include ChatGPT Codex credit and these validation limits. Added three maintenance tasks, recounted 374 tasks, rebuilt search and pushed commit 11c62c7 to origin/master. The remote working tree was clean; the existing project entry was updated without duplication. For a second US local Twilio number, the checked public price was $1.15/month plus call and feature usage; no number was provisioned. Prefer verifying monitor sound and context behavior before adding another caller ID.

The user clarified that the sound control must be a true tap-to-toggle switch. Implemented Sound on/off with role=switch and aria-checked, a separate Test sound button, and a localStorage preference per browser/device. Off immediately zeros master gain, clears local queues, stops ringback and suspends the local context; remote conversation and transcription continue. Incoming muted audio is discarded, and later calls preserve Off instead of re-enabling automatically. On resumes audio in the user gesture and restores gain. Test sound is disabled while Off. Browser tests now verify both switch states, persisted preference and an unchanged active call when muting.

Final toggle verification passed in Chromium and WebKit: muting preserves the active remote call and transcript, the next call preserves Off, and a reload preserves Off without silently creating an audio context. Each engine also passed the complete real-monitor-WebSocket-to-output-graph check. The final local validation remains 49 audio/server tests plus two browser checks per engine. Before a real call, refresh the page, turn Sound on and use the separate Test sound button; older cases need prose context through Edit context if missing or link-based.
