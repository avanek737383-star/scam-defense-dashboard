# Scam Defense Dashboard

A private, supervised phone dashboard with local speech recognition, local
dialogue, and neural speech synthesis.

> **Published-history note (Dec 22, 2026):** this repository is a
> scrubbed-history mirror of the live deployment. Every real phone number
> in the code, tests, docs, and commit history was rewritten to a
> fictional 555-01xx number (area codes and formatting preserved), and no
> secrets, call data, or credentials are tracked. The live dashboard runs
> from a separate private checkout with its real configuration in a
> git-ignored `.env`; future syncs to this repo must be re-scrubbed the
> same way before pushing.

## Dan deployment (v0.3.0, Dec 22 2026)

The dashboard now runs on Dan (`fedora`, `~/scam-defense-dashboard`) as
systemd user services with linger — no start/stop controls, and it
auto-resets after every call ready for the next one.

- Dashboard (tailnet only): `https://fedora.taile72a68.ts.net:8520/`
  (Tailscale Serve → `127.0.0.1:8520`)
- Twilio webhook/media (public, signature-required): Tailscale Funnel
  `https://fedora.taile72a68.ts.net/` → `127.0.0.1:8788`.
  Outbound callback URLs are set per call from `WEBHOOK_PUBLIC_BASE_URL`;
  the numbers' inbound Voice webhook points at
  `https://fedora.taile72a68.ts.net/twilio/voice/incoming`.
- Persona model: Llama 3.2 3B **Q3_K_M** in local Ollama
  (`scam-ollama.service`, `127.0.0.1:11434`), full offload on the GTX 1050
  2 GB. Fit requires `num_ctx=2048`, `num_gpu=99`, **`num_batch=64`** —
  the default batch makes a ~587 MiB Vulkan compute buffer and the runner
  aborts. Measured Dec 22 2026 with the real persona prompt: 1,881 MiB
  VRAM, warm first-token ~0.5 s, total reply 1.8–3.0 s, ~18 tok/s.
  The model is warmed with the call's persona prompt during dial preflight.
- FAH yield: call/model activity pauses Dan's Folding@home GPU folding
  (`fah-gate.mjs`, same pattern as the AI File Indexer); after 5 idle
  minutes the model unloads and folding resumes. Only folding the gate
  paused is resumed; a fail-safe timer (`deploy/fah_failsafe.py`) resumes
  even if the dashboard dies. Shutdown also resumes folding.
- Speech: Whisper `ggml-small.en` via repo-local static `bin/whisper-cli`
  (CPU), Edge neural TTS via `tts-venv`, espeak-ng offline fallback,
  tesseract OCR (upscaled/inverted second pass for dark screenshots).
- Units: `deploy/scam-defense-dashboard.service`,
  `deploy/scam-ollama.service`, `deploy/scam-defense-fah-failsafe.*`
  (installed to `~/.config/systemd/user/`, enabled, linger on).
- Secrets live only in the mode-600 `.env`; never committed or printed.

### Mac rollback

The Mac copy (`~/Documents/AI Projects/Scam-Defense-Dashboard`, v0.2.1)
is untouched. To roll back: stop the Dan services
(`systemctl --user stop scam-defense-dashboard scam-ollama`), point the
numbers' Twilio Voice webhook back at the Mac funnel
`…/twilio/voice/incoming`, and launch the Mac dashboard as before.
The codebase also still supports the Mac directly:
`PERSONA_BACKEND=apple` with `FAH_GATE` unset.

## Mac launch (rollback / legacy)

Double-click **Scam Defense Dashboard.app** on the Desktop. It opens a Terminal session. Open the local or private dashboard address below in your browser. Keep that Terminal session open while using the system. Press **Control+C** in it to stop the server, end active calls and remove this project's Tailscale routes. Starting the dashboard does not dial automatically.

The backup **Stop Scam Defense Dashboard.app** is in `~/Desktop/mining et. al cmds`. It opens a brief Terminal stop command for the same operation if the running Terminal window is hard to find. The duplicate Desktop `.command` shortcut is archived under `docs/legacy-launchers`. The project lives at `~/Documents/Scam-Defense-Dashboard`; the old dashboard LaunchAgent is retired, so it does not restart in the background after Control+C.

Shutdown releases the dashboard's audio work and screen-awake lock. The existing shared Apple `fm serve` service stays available for other local tools; the launcher does not stop that shared service. A normal stop does not enable the dashboard's persistent emergency-stop flag. The top Hang up call control does not enable a persistent stop flag.

Configuration is stored in a mode-600 `.env`. Credentials are never returned through the dashboard API.

Private dashboard: `https://the-macsimal-computing-experience.taile72a68.ts.net:10000/`

Local dashboard: `http://127.0.0.1:8787/`

## Connection and calls

Twilio connection settings are hidden from the dashboard. Existing credentials remain in the local mode-600 `.env`; do not put them in chat or commit them. The desktop launcher and network routes are unchanged.

Desktop uses the saved-case list. Mobile also has a swipeable carousel showing the same active cases in the same order. Repeated end cards and scroll settling let it loop at either end without reaching a hard scroll boundary. It has no arrow buttons or position counter. Keyboard carousel shortcuts apply only while the mobile carousel is visible; desktop users choose the case's Call button. The case log and recycle bin are visible on desktop only; mobile uses the carousel. Recent activity is hidden on both layouts. Deleting a case still archives it and shows an Undo button. Saving explicitly selects the newly created case and scrolls to the top; background polling does not move the page. Form text is at least 16 px to avoid iPhone field-focus zoom, and layout columns fit within the viewport.

Case context is required before calling. Describe the situation in words; links are rejected because the local model has no browsing tool. Existing cases can be updated with Edit context. Use Call on a confirmed case to dial; preflight validates context, selects a character and opening line, and synthesizes the opening and voicemail before contacting the carrier. **Hang up call** at the top ends active calls and permits the next call immediately, without a Resume step. The old latched stop flag is cleared when the updated server starts. A short locally generated three-note hangup tone plays after successful operator termination. The combined call panel puts current status, Sound on/off and Test sound, and an expandable Live transcript above the mobile carousel. The separate Live Control panel is removed. Physical numeric keys still send DTMF during a call, and automatic IVR handling remains available.

Arthur waits for the remote party to speak; on a quiet outbound line he opens after 6.5 seconds. Confirmed caller speech cancels that fallback, including while recognition is running. A brief line click does not suppress it. Recognition waits for 1.6 seconds of silence between turns. Active speech, including the thinking cue, uses an 800 ms onset grace period and requires about 280 ms of high-energy speech for interruption; lower-volume echo is excluded from recognition during playback. These thresholds still need real-call verification across different lines.

After completed playback, 12 seconds without a caller response prompts one “Hello? Are you still there?” per turn. A goodbye closes the conversation after Twilio acknowledges playback. Missing acknowledgments time out visibly instead of leaving playback stuck. Monitor reconnection restores transcript context, and a suspended mobile audio context retains up to five seconds of recent audio until it can resume.

Voicemail prompts pause conversation. A sustained beep of at least 160 ms followed by 300 ms of quiet, or 3.5 seconds of continuous quiet, opens the message gate. Prompt audio is tracked during recognition, so an earlier beep is retained. The previous unconditional four-second timeout no longer starts a message over an unfinished greeting. After 30 seconds without a clear ending the call ends without attempting a message. Full mailboxes end without a message. The callback message is synthesized and cached before dialing. Prompt readiness is rechecked immediately before playback after any synthesis work, preventing a resumed greeting during synthesis from receiving a stale ready decision. Confirmed beeps do not interrupt Arthur or become recognized caller turns; beep detection requires narrow-band energy concentration to distinguish tones from harmonic speech. Callback messages finish on playback acknowledgment, with a 300 ms network tail, rather than a guessed duration.

## Storage and lifecycle

Cases and audit events are stored under `data/`; timestamped transcripts and call summaries are saved under `data/calls/`. Speech recognition and synthesis use temporary local files that are removed after each operation. Carrier recording remains controlled by the existing `ENABLE_RECORDING` environment setting; this fix pass did not change it. Synthetic test samples under `data/local-test-*` are development artifacts, not phone recordings.

Each case has a collapsed **Case memory** disclosure above the call count and Direct VM controls. Expand it to read the evolving master summary. The local model merges new post-call summaries into this master, preserving claims, unresolved points, dates and contradictions. Only the master (up to 2,400 characters) and original context enter live calls; individual summaries remain saved for checking or rebuilding it. Updates are serialized per case, and failed updates retain the previous master and retry on the next call. Existing saved summaries are merged at startup in batches. Each call takes a snapshot of the latest available master.

Dialogue uses the existing local Apple Foundation Models service (`fm serve`, port 1976), with no tools attached. There is no Qwen/LM Studio fallback or automatic large-model loading. Apple manages its model memory. The screen-awake lock is released after the last dashboard session expires, unless a call or local trial still needs it.

When Apple declines a turn, times out, or is unavailable, Arthur uses a short scripted clarification. The guardrails remain enabled and the dashboard does not retry refused prompts against another model. These replies contain no private details and cannot perform actions. A speech recognition or synthesis failure skips that turn and leaves AI listening for the next caller turn. Manual takeover remains optional. Close/end calls before stopping the app; if the server cannot terminate a call, use the Twilio Console.

Server output is shown in the running Terminal session. Application files and persistent state remain in this project folder.

## Files

- `server.mjs`: authenticated API, Twilio callbacks, WebSocket routing, model lifecycle
- `audio.mjs`: mu-law/PCM conversion, endpointing, Whisper, Apple on-device dialogue, macOS `say`
- `voice-session.mjs`: conversation turns, cancellation, interruption and takeover
- `public/`: dashboard interface
- `tests/`: isolated tests, including a mocked Twilio service (no paid calls)
- `prototypes/grandpa-voice/`: original September 5 text benchmark
- `docs/status.md`: current handoff and outstanding work

## Checks

`npm test`

The server integration test uses an isolated temporary state directory, fake credentials, and a mocked Twilio API. It never places a phone call. Local-loop/persona-check scripts exercise real local models and synthetic speech, also without dialing.

The optional browser suites are `npm run test:ui`, including a real local monitor WebSocket-to-Web-Audio output check with a mocked carrier. Set `PLAYWRIGHT_MODULE` to an installed Playwright `index.mjs` and optionally `BROWSER_EXECUTABLE` to a Chromium executable. `UI_QA_DIR` enables screenshots. It uses synthetic cases and mocked call endpoints, never real contacts or credentials.

Connected status cannot regress to queued or ringing when REST responses or status callbacks arrive late. The optional UI suite supports `BROWSER_ENGINE=webkit` as well as Chromium; browser checks cover repeated loops, both layouts, focus sizing, Undo, save selection and hangup/redial.

## Context and character planning

Outgoing calls use a per-call profile from call-profile.mjs. The installed Daniel, Grandpa and Grandma English voices are paired with consistent fictional names and slower speaking rates. The next call to the same number avoids the immediately previous voice and opening template. Case context determines the opening topic and is included in every model turn, scripted clarification and voicemail. A simple Hello uses the prepared opening instead of the former hardcoded billing greeting. A name question receives the selected name; direct AI/human identity questions receive an honest AI-assistant answer. Internal foundation-model descriptions and unrelated prize-to-billing drift are rejected. The model remains tool-free and its guardrails stay enabled.

The selected voice and rate are used for all speech, including thinking cues and voicemail. Speech caching is keyed by voice, rate and text and bounded to 96 entries. Caller-initiated farewells can end the conversation; an unsolicited generated goodbye cannot do so. Personal recorded greetings such as being in a meeting and promising a callback enter a possible-voicemail wait that requires a beep. Without a confirmed tone, the assistant returns to listening rather than automatically hanging up.

Sound on/off is a real local-monitor toggle, remembered in this browser on this device. Sound off immediately mutes, stops queued local playback and suspends the audio context while the remote call and transcript continue. Calls respect the selected setting. Sound on unlocks playback from the click/tap gesture; Test sound is a separate button. The status distinguishes blocked playback, waiting for audio and receiving audio. The monitor copy of AI speech is paced on an absolute 8 kHz timeline, with drift correction and a clearable queue, instead of arriving as a whole utterance burst. Confirmed natural playback completion does not send redundant clear events that can erase the monitor tail. Real-device volume, routing and remote human audibility still require a live listening check.

Call events and API snapshots carry revisions so late HTTP state cannot overwrite a newer connected/speaking event. A successful save jumps to the top only when the user has not navigated since submission; intervening scroll, touch or keyboard input preserves the user's position. Form saving is guarded against duplicate submissions.

Archiving and restoring carries each case’s master memory and individual summaries with it. Permanently deleting a case or emptying the bin removes its stored call JSON records too. Speech rate varies by up to 12 words per minute around the selected voice’s base rate, bounded to 130–175 WPM, and stays consistent within each call. Direct AI identity questions still receive a truthful answer.
