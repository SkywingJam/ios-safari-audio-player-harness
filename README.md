# iOS Safari audio player engine + black-box recording judge

Two parts that were built together:

- **[`engine/`](engine/)**: a framework-free ES module that plays audio on iOS Safari with a live parametric EQ, gapless playlists and lock-screen controls, and keeps Web Audio out of the playback path.
- **[`harness/`](harness/)**: a recording judge for that kind of player. The page plays a synthetic test tone that encodes its own position; the judge records what actually comes out of the audio device and scores only the waveform. Nothing the page reports about itself is used for scoring.

The judge is the reason this repository exists: it answers "does the player work?" with measurements from the output, not with the player's own events and counters.

## The problem

A web audio player with an EQ on iOS Safari runs into WebKit behaviour that the page cannot see:

- Once a media element is routed through Web Audio (`createMediaElementSource`), WebKit can play audio from the old position after a seek ([WebKit bug 294248](https://bugs.webkit.org/show_bug.cgi?id=294248)), and the `AudioContext` clock can freeze after the page returns from the background.
- The engine's measurement notes list 16 Mac Safari behaviours (M1–M16) and 13 iPhone behaviours (I1–I13) that its design depends on, for example a `pause()` that keeps rendering 0.15–0.2 s of audio while `currentTime` has already stopped (M3), or a page that is suspended 10–20 s after it goes silent in the background (I1). They are in [`engine/README.zh.md`](engine/README.zh.md) (Chinese).
- Page-side signals are not evidence. In one lock-screen run the element reported `playing` and its clock advanced while the recorded output was all zeros.

So the two questions are: how to build a player that avoids those paths, and how to test it without trusting the page or listening by ear.

## The engine (route D)

```
PCM (whole-file decode, or frame ranges from a server)
  -> stateful JS biquad PEQ (Equalizer APO text format)
  -> WebCodecs AAC-LC 256 kbps
  -> fragmented MP4
  -> ManagedMediaSource
  -> one native <audio> element
```

To iOS this is a standard audio element, so background playback, the lock screen and Media Session behave as Safari expects. An EQ change re-renders the audio ahead of the playhead and splices it in; a seek replaces the buffer. Details, options and the measured behaviours each design rule is based on: [`engine/README.md`](engine/README.md). The server side of the PCM path is a small HTTP contract: [`docs/pcm-segment-api.md`](docs/pcm-segment-api.md), with a reference implementation in `engine/tools/pcm-local.mjs`.

## The judge

**Test tone** (`harness/lib/signal.mjs`). Every 40 ms block carries:

| Component | Frequencies | Purpose |
|---|---|---|
| 81 sync sines | 3600–5600 Hz | phase within the block, finer than one sample |
| 24 FSK pairs | 1000–3350 Hz | block number (18 bits) + CRC-6: the whole-number part of the position, up to about 2.9 h. Each pair compares two tones 50 Hz apart, so EQ gain does not flip bits |
| 4 pilots | 125 / 700 / 3450 / 6250 Hz | their levels identify the active EQ profile |
| empty band | above 6.3 kHz | energy above 12 kHz marks a click or a discontinuity |

**Analysis** (`harness/lib/analyze.mjs`). The recorder writes short noise markers into silence to measure the loopback offset, and maps every recorded sample to the host clock with Core Audio timestamps. Command times come from the page clock, aligned through WebDriver round trips; a run whose total alignment error exceeds 10 ms is invalid. The analyzer decodes position over time from the recording (sliding DFT, CRC-checked block numbers, then sample-level correlation against the reference signal), and turns it into events: when each command became audible, at which position, how much stale audio leaked, what the EQ switch dropped or repeated, dropouts, jumps, clicks, clipping, drift.

**Scoring** (`harness/lib/score.mjs`, `harness/thresholds.json`). Two levels, no single score: *gates* must pass, *goals* are reported with their distance. Some gates are absolute, others are relative to a plain `<audio>` element measured in the same invocation. A missing measurement fails; it never passes by default. Selected gates:

| Check | Gate | Goal |
|---|---|---|
| start / resume latency | median ≤ native + 50 ms | max ≤ 150 ms |
| seek latency | median ≤ native + 50 ms | max ≤ 300 ms |
| stale audio replayed after a seek or resume | ≤ 10 ms | |
| audible while paused (seek during pause) | 0 ms | |
| EQ switch latency | ≤ 500 ms | ≤ 100 ms |
| EQ switch silence | ≤ 400 ms | 0 ms |
| content repeated / skipped at an EQ switch or resume | ≤ 60 ms / ≤ 30 ms per event | |
| dropouts, position jumps, garbled audio, block errors in steady playback | 0 | |
| clicks in steady playback | 0 | |
| clicks at transport commands | ≤ native, per event | 0 |
| clipped samples | 0 | |

The repeat/skip limits were chosen by the project owner after listening on an iPhone ("better to hear a word twice than lose one"); each entry in `thresholds.json` says whether it was confirmed or inferred.

**Controls.** In a `--mac` invocation a plain `<audio>` page is the negative control (must show ≤ 10 ms replay after every seek and resume) and a prototype page that routes the element through Web Audio is the positive control (must show ≥ 100 ms of replayed old audio after at least one seek, the WebKit 294248 signature). If either control misbehaves, the judge, not the player, is suspect.

## How the judge itself is checked

Layer 1 (`harness/verify --fast`, offline) builds synthetic "recordings" from known timelines (AAC round trips through two encoders, 44.1→48 kHz resampling, gain changes, clock drift, command jitter, loopback offset), injects known defects, and requires that each defect is caught by its own check, measured close to its true size, and that no other check fires. It also requires that broken measurements can never score as passed: no test tone, no markers, a 30 ms alignment error, missing fields, a page clock step.

On 2026-12-18 in this repository: **117 / 117 self-test cases passed** (159 s, Apple Silicon Mac, macOS 15, Node 24, ffmpeg 9.1). Measured detection limits (from those cases, see [`harness/README.md`](harness/README.md)):

- dropouts ≥ 5 ms are detected reliably;
- position jumps between segments ≥ 20 ms long with an offset change above about 2 ms;
- a misplacement by an exact multiple of 40 ms (which short windows cannot tell apart) ≥ 20 ms through missing blocks, 5–10 ms through weak blocks only when the recording's baseline margin is high (PCM or Apple AAC, 50–100 dB).

Several groups of self-test cases come from independent review rounds by a model from a different family than the one that wrote the judge; each round looked for ways the judge could pass a broken run or miss a fault.

## Evidence and limits

- **Recorded runs.** 578 recorded test runs between 15 and 17 November 2026 (Mac regression, long runs, self-checks and iPhone), 64 of them on an iPhone, per [SkywingJam Lab Vol. 02, "Grading a player without listening to it"](https://skywingjam.com/lab/vol-02/01-reverie.html). The pass rate over those runs is not a quality curve, because the gates changed along the way. The run log and recordings are not part of this repository; layer 2 and 3 runs can be reproduced with the hardware below.
- **Output devices.** EQ timing has been calibrated on a virtual output device (BlackHole) only; built-in speakers, headphones and Bluetooth are not measured.
- **Lock screen.** iPhone USB audio capture stops about 2 s after the phone locks, so the USB path cannot record lock-screen playback; the AirPlay-to-Mac path can, but a plain `<audio>` element is then played by the Mac itself (P1, P2 in the engine notes).
- **User gesture.** The default command path (WebDriver execute script with autoplay allowed) does not test iOS's "start only inside a user gesture" rule; `--commands click` does, on the Mac only.
- **Route D margin.** The AAC route records with only about 15 dB of block-decoding margin on Safari, so 5–10 ms misplacements by an exact multiple of 40 ms are not detectable in its recordings.
- **Platform.** Layers 2 and 3 are macOS-only (BlackHole, `safaridriver`, Core Audio and CoreMediaIO helpers in Swift). Results were measured on Safari 27.x.
- **Authorship.** The code was written by AI coding agents under the author's direction; the engine and the judge had different authors, and reviews came from a different model family. The original project, including the server, is private; this repository was extracted from it without history.

## Running it

Requirements: macOS, Node 22 or later (tested with Node 24), `ffmpeg` on `PATH` (or `FFMPEG=/path/to/ffmpeg`), `/usr/bin/afconvert` (part of macOS). Layer 2 additionally needs [BlackHole 2ch](https://github.com/ExistentialAudio/BlackHole), Safari's *Allow Remote Automation*, and the Xcode Command Line Tools (`swiftc`). There are no npm dependencies.

```sh
# Engine unit tests (Node, fake browser objects; about 35 s)
cd engine && npm test

# Stand-alone demo: renders a test tone, serves the demo page with whole-file decode and the PCM API
cd engine && npm run demo        # then open the URLs it prints in Safari

# Layer 1: judge self-test, offline (about 3 min)
harness/verify --fast
```

Layers 2 and 3 play audio and change system settings while they run:

```sh
harness/verify --mac                         # Mac Safari, recorded through BlackHole
harness/verify --mac --page engine/demo/index.html --page-root engine --name engine --targets native
harness/verify --device                      # iPhone Safari over USB (probes first)
harness/verify --restore-audio               # put the output device back after an interrupted run
```

`--mac` switches the system's default output to BlackHole and its volume to 1.0 for the duration of the run, and restores both afterwards (also on error or Ctrl-C). Stop a run with Ctrl-C on the `verify` process only; killing `safaridriver` or quitting Safari mid-session leaves Safari paired with a dead session. Safari must be started by `safaridriver` (quit it first if you opened it yourself). Full instructions: [`harness/README.md`](harness/README.md).

## Repository layout

| Path | Content |
|---|---|
| `engine/src/` | the engine: `engine.js` (player), `peq.js`, `fmp4.js`, `plan.js`, `sources.js` |
| `engine/test/` | Node tests with WebKit-like fakes (`fakes.mjs`) that apply buffer changes only when the update completes, as WebKit does |
| `engine/demo/`, `engine/tools/` | demo page, dev server, reference PCM server, long-file memory check |
| `harness/lib/` | test tone, analyzer, scoring, runners (Mac, iPhone, long runs), self-test |
| `harness/pages/` | native control pages, command channel, adapters; `prototypes/` holds the two earlier prototype pages used as controls and baselines (Chinese UI) |
| `harness/tools/` | Swift helpers: loopback recorder and output routing, iPhone audio capture, display state, a dev-only WKWebView WebDriver |
| `docs/pcm-segment-api.md` | the PCM segment API contract |

The detailed design notes are in Chinese and kept as reference (`*.zh.md`); the English documents are the entry points.

## Third-party software

Nothing third-party is bundled. The code uses Node built-ins, browser APIs and Apple system frameworks. Tools invoked at run time, not distributed here:

| Tool | Used for | License |
|---|---|---|
| [FFmpeg](https://ffmpeg.org/legal.html) | encoding test-tone variants, decoding non-WAV sources for the PCM server, simulated AAC round trips | LGPL-2.1+ (GPL with some build options) |
| [BlackHole](https://github.com/ExistentialAudio/BlackHole) | virtual loopback output for layer 2 | GPL-3.0 |
| [SwitchAudioSource](https://github.com/deweller/switchaudio-osx) | optional, reading the current output device | MIT |
| `afconvert`, `safaridriver`, `swiftc` | Apple AAC encoding, Safari automation, building the Swift helpers | part of macOS / Xcode Command Line Tools |

The PEQ uses the RBJ Audio EQ Cookbook biquad formulas (the same formulas Equalizer APO uses) and reads Equalizer APO's text format; no code from Equalizer APO is included.

## License

Not chosen yet.
