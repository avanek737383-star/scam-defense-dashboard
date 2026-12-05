# Archive notes

This repository is a clean snapshot of the Scam Defense Dashboard code, pushed
December 5, 2026. The source of truth remains the original project folder on
Andrew's Mac (`~/Documents/AI Projects/Scam-Defense-Dashboard/`); this archive
does not replace it and the two can drift — production changes happen on the
Mac first.

## Redactions in this copy

- Andrew's personal phone numbers (cell and Google Voice lines) were replaced
  with `[REDACTED-PHONE]` wherever they appeared in code, tests, and notes
  (18 spots across 10 files). Numbers belonging to scam callers and obvious
  test fixtures (555 numbers) were left as-is — they are the project's subject
  matter.
- Test files contain dummy login credentials used only as test fixtures; no
  real credential appears anywhere in this snapshot (verified by a secrets
  audit before pushing).

## Excluded from this snapshot

- `.env` (live credentials, mode 600) and `Login details.txt` — never archived.
- `data/` — live call recordings, call logs, and state (real case data).
- `backups/` — dated local backup snapshots of the whole project.
- `node_modules/` and `tts-venv/` — dependencies, reinstallable.
- All `*.bak-*` files — dated hand backups of individual files.
- The compiled `.app` bundles and the compiled `ocr_helper` binary — the
  OCR helper's source (`ocr_helper.swift`) is included instead.
- `public/` image binaries (favicons/touch icons) — the SVG favicon is kept.
- `prototypes/grandpa-voice/` benchmark result JSON files (output data); the
  benchmark script and its README are included.
- `.env.example` IS included: it contains only placeholder values.
