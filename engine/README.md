# Player engine (route D)

A framework-free ES module that plays audio on iOS Safari (and desktop Safari / Chromium) through one native `<audio>` element, with a live parametric EQ and gapless playlists:

```
PCM -> stateful JS biquad PEQ -> WebCodecs AAC-LC 256k -> fMP4 -> ManagedMediaSource -> <audio>
```

There is no real-time `AudioContext` in the playback path. PCM comes from decoding a whole file in the browser (`{ url }` items, for short files) or from a server by frame range (`{ pcm }` items, see [../docs/pcm-segment-api.md](../docs/pcm-segment-api.md)). The engine was extracted from the AAC branch of `harness/pages/prototypes/d.html`, which stays as the harness baseline target `d-aac`.

The detailed design notes, including every measured WebKit/iOS behaviour the design depends on (M1–M16 on Mac Safari, I1–I13 on iPhone, P1–P6 about the measurement path), are in Chinese: [README.zh.md](README.zh.md).

## API

```js
import { RouteDPlayer, parseProfile } from './src/index.js';
const player = new RouteDPlayer();              // options: DEFAULTS in src/engine.js
player.setProfile(parseProfile(apoText));       // Equalizer APO text; null = bypass
await player.setPlaylist([{ pcm: '/api/v1/files/12/pcm', title, artist, artwork }, …]);  // or { url } for whole-file decode
player.play();          // calls el.play() synchronously: call it inside the tap handler on iOS.
                        // Rejects only if this play is refused (NotAllowedError…; state returns to paused, event
                        // playblocked); resolves if a later pause()/play()/playlist change supersedes it.
player.seek(42.5); player.pause(); player.next(); player.previous();
player.state();         // { ready, paused, currentTime, duration, index, count, status, retrying, error, ended, … }
player.setPlaybackRate(1.5);                    // 0.25–4
player.setPauseKeepAliveSec(1800);              // how long a paused page keeps itself alive (iOS suspends silent pages)
player.setMediaSessionSkip('track');            // lock-screen buttons: 'seek' (±10 s) | 'track'
player.clipStatus();                            // two-level clipping warning: 'ok' | 'y' | 'r'
player.addEventListener('statuschange', …);     // also: play, pause, timeupdate, trackchange, trackpending, ended,
                                                // clip, error, preparing, sourcechanged, waiting, peqswitch,
                                                // peqeffective, peqdeferred, playblocked, trace
```

Do not call control methods synchronously from inside an event listener; defer them with `queueMicrotask`.

## How it behaves (summary)

- **Seek**: a transaction: the old buffer is dropped, the target range is encoded, playback resumes with a short fade-in once data is in place. A zero-distance seek is nudged by 1 ms because WebKit does not refill the renderer for a seek that goes nowhere.
- **EQ switch**: the filter state is carried across, audio ahead of the playhead is re-rendered with the new profile and spliced in; while the page is hidden the switch is deferred until it is visible again.
- **Playlist**: the next track is prepared after 2 s of play or when the page goes to the background, and joins without a gap. Rapid next/previous presses coalesce.
- **Background and lock screen**: while paused, the same element plays silence for a limited time so iOS keeps the page alive and the lock-screen controls keep working.
- **Failure**: network failures and 5xx are retried; a definitive error (422, 404) stops before the bad stretch instead of skipping it.

## Files

| File | Content |
|---|---|
| `src/engine.js` | `RouteDPlayer`: element, SourceBuffer queue, encode scheduling, seek and EQ transactions, playlist, Media Session, background policy, clipping |
| `src/peq.js` | Equalizer APO text parsing, RBJ biquad coefficients, response and peak, stateful `Cascade` |
| `src/fmp4.js` | fMP4 init and media segments for AAC-LC |
| `src/plan.js` | pure calculations: 1024-frame grid, encoder priming, splice points |
| `src/sources.js` | `MemorySource` (whole-file decode), `PcmSource` (PCM segment API), `PcmPool` (in-flight limit) |
| `demo/index.html` | demo page; the buttons and `window.playerControl` (harness interface) call the same actions |
| `tools/demo.mjs` | renders the harness test tone into WAV tracks and starts the dev server |
| `tools/serve.mjs` | loopback dev server: this directory, `/media/<i>` with Range, and the PCM segment API |
| `tools/pcm-local.mjs` | reference implementation of the PCM segment API (48 kHz WAV) with latency / preparing / broken-stretch simulation |
| `tools/pcm-long-check.mjs` | long-file check in Mac Safari: memory of the engine and the WebContent process over hours (uses the harness lock; routes output to BlackHole) |
| `test/` | Node tests |

## Tests

```sh
npm test            # node --test test/*.test.mjs
```

The tests run the whole engine against fake browser objects (`test/fakes.mjs`): a fake encoder with a 2112-sample delay, a fake SourceBuffer that parses the fMP4 it receives, and an identity ramp signal (`x[i] = i / 2^24`) so every AAC frame in the buffer can be traced back to its source position and encoding round. The fakes follow WebKit rather than the spec where they differ: appends and removes take effect only when the update completes, a new seek cancels the previous one's completion, `play()` resolves only when playback starts. An earlier, more obedient fake hid a real defect; `test/fakes.test.mjs` checks the fakes themselves.

On 2026-12-18 in this repository: 619 tests, 617 passed, 0 failed, 2 todo (Node 24.24, about 33 s).

These tests prove logic, not sound: latency, stale audio, dropouts, clicks and EQ timing are measured only by the recording judge in [`../harness/`](../harness/). Sections the Chinese notes mark as "只在 Node 假环境里验证过" (verified only against the Node fakes) have not been verified on a real iPhone.

## Demo

```sh
npm run demo                       # node tools/demo.mjs [--tracks 3] [--track-seconds 60] [--port 8093]
```

It renders three 60 s tracks cut from one continuous timecode timeline into `.cache/`, starts the server on `127.0.0.1:8093` and prints two URLs: whole-file decode (`?list=/media/0,/media/1,/media/2`) and the PCM segment API (`?pcm=0,1,2`). Other page parameters: `?peq=off|A|B`, `?skip=track`, `?seekhead=1`, `?warmprev=1`; see the comments in `demo/index.html`. To reach it from an iPhone on the same network, start `tools/serve.mjs` with `--host` set to the Mac's LAN address.
