# Grandpa voice prototype

Local text benchmark using the existing Liquid LFM2.5-1.2B model in LM Studio.
Python standard library only. No Twilio calls, credentials, or paid services used.

## Run

With Liquid loaded in LM Studio:

```sh
~/.lmstudio/bin/lms server start --port 1234 --bind 127.0.0.1
python3 benchmark.py liquid/lfm2.5-1.2b --output liquid-results-new.json
```

The script runs eight sequential conversation turns, streams replies, and saves
the transcript and elapsed times. The first turn is reported separately because
prompt processing can make it slower. First-content timing is not audible latency;
speech recognition, endpoint detection, network transport, and speech synthesis
would add delay. First-sentence timing uses punctuation as an approximate boundary.

## Observations, September 5, 2026

Two runs completed with no truncated replies. The original prompt produced role
confusion: Arthur sometimes offered technical support. The revised prompt improved
some replies, but the opening still offered help and replies included an `Arthur:`
prefix. Persona quality has not passed review for live use.

The revised run started its first reply in 0.98 seconds. Subsequent turns started
in 0.26–0.33 seconds and completed in 0.70–0.90 seconds. These are a small local
sample, not a sustained performance or end-to-end voice benchmark.

Files: `liquid-results.json` preserves the initial baseline;
`liquid-tuned-results.json` records the revised prompt in `benchmark.py`.

Next: tune the opening and role consistency, remove speaker labels before speech,
then connect an inbound Twilio test call with streaming speech and interruption
handling. No telephone bridge has been implemented yet.
