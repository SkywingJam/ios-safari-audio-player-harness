# Player harness (recording judge)

Grades a web audio player without listening to it: the page plays a synthetic test tone that carries its own timecode, the harness records the real output, works out from the waveform what was heard and when, and scores it against the time each command was sent. Metrics the page reports about itself are never used for scoring.

The full description (every metric's definition, the scoring rules, the self-test cases, long runs, iPhone runs) is in Chinese: [README.zh.md](README.zh.md). The interface a player implements: [CONTROL_INTERFACE.md](CONTROL_INTERFACE.md).

```sh
harness/verify --fast            # layer 1: analyzer self-test (offline, about 3 min)
harness/verify --mac             # layer 2: Mac Safari, recorded through the BlackHole loopback
harness/verify --mac --page path/to/engine.html --repeat 3   # a page outside the harness (CONTROL_INTERFACE.md)
harness/verify --soak --page … --page-root …                 # about 29 min of playlist playback on Mac Safari
harness/verify --device          # layer 3: iPhone Safari over USB (probes, runs if available)
harness/verify --reanalyze DIR   # re-analyse a stored run after changing the analyzer
harness/verify --restore-audio   # put the default output back after an interrupted run
harness/verify --help            # all options
```

Output: a score JSON on stdout and a compact table on stderr (also saved as `.runs/mac-*.md`); full results in `.runs/`; one line per run appended to `runs.jsonl` (not tracked). Exit codes: 0 all passed, 1 something failed, 2 error, 3 blocked by the environment (for example Safari remote automation off; the reason and the steps are printed).

## Requirements

- macOS, Node 22+, `ffmpeg` on `PATH` (or `FFMPEG=…`), `/usr/bin/afconvert`.
- Layer 2: [BlackHole 2ch](https://github.com/ExistentialAudio/BlackHole), Safari → Settings → Advanced → *Show features for web developers*, then Develop → *Allow Remote Automation*; the Xcode Command Line Tools (`swiftc` builds the helpers in `tools/` on first use).
- Layer 3: an iPhone with Web Inspector and Remote Automation enabled (Settings → Apps → Safari → Advanced), connected by cable, unlocked and trusted; the terminal app allowed to use the camera (iPhone screen/audio capture counts as a camera-class device).

## Layers

**Layer 1, `--fast`** (`lib/selftest.mjs`, `lib/sim.mjs`): synthetic recordings from known timelines, through AAC round trips (Apple and ffmpeg encoders), 44.1→48 kHz resampling, gain changes, clock drift, command jitter and loopback offset, with known defects injected. Each defect must be caught by its own check and measured close to its true size, with no other check firing; clean controls must pass with every event measured within tolerance (latency ±7 ms, position ±5 ms, stale audio ±15 ms, EQ ±15 ms). Broken measurements (no tone, no markers, a 30 ms alignment error, missing fields, page clock steps) must never score as passed.

**Layer 2, `--mac`**: a local server (127.0.0.1 only) serves the tone, the harness pages and the prototypes with an adapter injected. The system output is switched to BlackHole with its volume at 1.0 (restored at the end, on error and on Ctrl-C; state in `.runs/route-state.json`), so nothing reaches the speakers. The recorder writes 3 markers into silence, `safaridriver` opens the page, a fixed-seed scenario of about a minute runs (start, near and far seeks, pause/resume, seek while paused, four quick seeks, EQ switches, playback through the +12 dB loud stretch) while `state()` is polled every 250 ms, then 3 more markers, the page is closed and confirmed silent, and only then is the output restored.

Targets (`lib/targets.mjs`): `native` (negative control: plain `<audio>`), `aplus-direct` (positive control: the A+ prototype with Web Audio capture and direct seeks, expected to replay old audio after seeks, WebKit 294248), `aplus`, `d-aac`, `d-fpcm` (prototype baselines, report only), and any external `--page`. Relative gates compare against native runs from the same invocation (`--baseline-runs`, default 3).

**Long runs, `--soak`**: a playlist cut from one continuous timeline, so a gapless track switch is uninterrupted timecode and any gap, overlap or jump at a switch shows directly. Scenarios: `farseek` (seeks beyond the buffered range, near and past the track end, while paused and minimized), `startseek` (start from a saved position, then seek while playing), `peqseek|refused|prevsil`, `ending`. `--source pcm` plays through the PCM segment API served by a throwaway reference server (`lib/backend.mjs`, `../engine/tools/pcm-local.mjs`), proxied same-origin.

**Layer 3, `--device`**: iPhone Safari, recorded through USB screen/audio capture (`tools/iosaudio.swift`) or AirPlay to the Mac (`--audio airplay`). No loopback markers on USB, so latency checks are reported, not scored. `--lock-tab` runs lock-screen schedules in ordinary Safari tabs opened by the user.

## Safety and etiquette

- The harness takes a machine-wide lock (`~/Library/Caches/player-harness/audio-run.lock`) before any recording run and waits for it; a stale lock is reclaimed.
- Stop a run with SIGINT to the `verify` node process only. Do not kill `safaridriver` or quit Safari while a session is open: Safari stays paired with the dead session.
- Safari must be launched by `safaridriver`. A Safari the user opened rejects automation sessions ("Safari was not launched for automation"); quit it first.
- On machines whose config says `silentOnly` (`~/Library/Application Support/player-harness/machine.json`, see `lib/machine.mjs`), the harness refuses to run unless every physical output is muted and the default output is the loopback device; it never fixes settings by itself. The check reads devices through a machine-local `audioctl` helper named in that config (not included in this repository; it lists output devices with their volume and mute state); without it a `silentOnly` machine refuses every audio run.
- Disk guard: refuses to start with less than 20 GB free; keeps at most 30 recordings / 6 GB in `.runs`.

## Files

| Path | Content |
|---|---|
| `verify` | entry point |
| `thresholds.json` | gates and goals, each marked as confirmed by the project owner or inferred |
| `lib/signal.mjs` | test-tone definition and rendering |
| `lib/analyze.mjs` | analyzer (constants in `P` at the top; re-run `--fast` after changing any) |
| `lib/score.mjs`, `lib/report.mjs` | two-level scoring with native baseline; compact summary and change against the previous commit |
| `lib/selftest.mjs`, `lib/sim.mjs`, `lib/simplayer.mjs` | layer 1 |
| `lib/mac.mjs`, `lib/device.mjs`, `lib/soak.mjs` | runners |
| `lib/backend.mjs` | throwaway PCM segment server for `--source pcm` |
| `lib/server.mjs`, `lib/webdriver.mjs`, `lib/scenario.mjs`, `lib/targets.mjs`, `lib/tones.mjs`, … | support |
| `pages/` | native control pages, command channel (`rph-common.js`), lock-screen agent, prototype adapters |
| `pages/prototypes/` | the two earlier prototype pages (route A+ `index.html`, route D `d.html`; Chinese UI) |
| `tools/*.swift` | loopback recorder and output routing, iPhone audio capture, display state, dev-only WKWebView WebDriver |
