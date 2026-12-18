# Player control interface (for testing)

The scenario scripts drive a player through this interface. The player only executes commands and **reports no quality metrics**: start latency, stale audio, dropouts, pops, PEQ switch time and the rest are all measured by the harness from the recording.

A real player implements this interface in its test build; no separate test page is needed. The prototype pages in `pages/prototypes/` do not have it: adapter scripts in `pages/adapters/` add it, injected by the harness server into the HTML response (the files on disk are not modified). A Chinese version of this document is in [CONTROL_INTERFACE.zh.md](CONTROL_INTERFACE.zh.md).

## 1. The object the page provides

```js
window.playerControl = {
  version: 1,
  capabilities: { peq: true, profiles: ['off', 'A', 'B'] },  // peq: false when PEQ is not supported

  pageReady(): boolean,                    // the page can accept load() (resources and buttons ready)
  load(url, opts?): Promise<void> | void,  // load a source; opts.startAt is the start position (s)
  play(): void | Promise,
  pause(): void,
  seek(seconds: number): void,
  setPeq(id: string): void,                // 'off' is bypass; other ids below
  state(): { ready, paused, currentTime, duration }
};
```

### Requirements per method

| Method | Requirement |
|---|---|
| `pageReady()` | Synchronous. The harness sends `load` only after it returns `true`. |
| `load(url)` | Start loading. May return a Promise, but the harness polls `state().ready` instead (up to 90 s). `load` itself must not make a sound. |
| `play()` | **Issue the play request synchronously inside the call** (for example `el.play()`); do not `await` anything first, or the user gesture is lost and iOS refuses. The call time is the command time; start latency is measured from it. |
| `pause()` | Same: the call time is the command time. Fades and similar count as after the command. |
| `seek(t)` | Called while playing and while paused. Of several calls in a row only the last one counts (seeks less than 1 s apart are one group, only the last target is measured; hearing an earlier target counts as stale audio). |
| `setPeq(id)` | Switch while playing or paused. Profile texts below. |
| `state()` | Synchronous, no side effects. `ready` means it can play at once; `currentTime` is **the position the UI and captions use**; the harness compares it with the position actually heard (caption sync offset). |

A thrown exception is recorded and makes the run invalid.

### PEQ profiles

The harness uses the profiles in `lib/profiles.mjs`, in Equalizer APO text format:

| id | Content |
|---|---|
| `off` | bypass |
| `A` | the prototypes' default test profile (preamp −4.2 dB, 10 bands) |
| `B` | preamp −4.2 dB only |

The harness identifies the active profile from the levels of four pilot tones (125 / 700 / 3450 / 6250 Hz). A new profile must differ from every existing one by at least 2 dB RMS over these four frequencies, otherwise runs are invalid (`peqSeparation`).

## 2. Command channel

The page loads `pages/rph-common.js` (injected by the server or the runner). It provides:

- `window.__rph.run({seq, type, args})`: the default. The harness runs each command inside one WebDriver execute-script call: it reads the page time (`performance.timeOrigin + performance.now()`), then calls `playerControl[type](...args)`. The session has `webkit:alwaysAllowAutoplay`, which stands in for the user gesture. This needs no frontmost Safari window and works with the screen off; on the iPhone, WebDriver clicks never complete, so it is the only way there.
- `#rph-go` button: for `--commands click`. The harness writes the command into `window.__rph.next`, then clicks the button with a WebDriver element click, so the command runs inside a real user gesture (to check whether starting depends on the gesture). Needs the Safari window frontmost and untouched (clicking an automated window shows a "stop automation" prompt and later clicks fail).
- `window.__rph.log`: page time, return time and exception of each command.

The harness aligns the page clock with the host clock and reports the error in the result's `alignment` field instead of assuming it is zero.

Note: the default execute path does not test the "start only inside a user gesture" restriction. A plain `<audio>` element was measured to behave differently on the two paths: with execute, resume after a paused seek lands exactly on target; with click it is about 168 ms late.

## 3. Testing a page outside the harness (`--page`)

An engine page does not have to live in `harness/`, and the harness code does not change:

```sh
# Local file: the page's directory (or --page-root) is served as /ext/, the test tone at /media/0
harness/verify --mac --page path/to/engine-test.html [--page-root path/to] [--name engine-d] [--repeat 3]

# A page served by another server: the test tone is passed to load() as an absolute URL (with CORS)
harness/verify --mac --page http://127.0.0.1:5173/engine-test.html --name engine-d
```

- The page only implements `window.playerControl` from section 1. The command channel `rph-common.js` is injected by the server (local file) or by the runner after load (URL); loading it twice is harmless.
- Capabilities: the harness reads `playerControl.capabilities.peq`; when `false` it skips the PEQ steps and marks PEQ checks not applicable. `--peq yes|no` overrides the page.
- `load(url)` receives the test tone: `/media/0` (same origin) for a local file, `http://127.0.0.1:<port>/media/0` for a URL. Range requests and cross-origin reads are supported.
- With a local file the page can reference anything under `--page-root` (modules, workers, wasm), nothing outside it, so pick a root that covers the engine source.
- Results go to `.runs/` and `runs.jsonl` like built-in targets, named by `--name` (default `ext-<file name>`).
- `--mac` and `--device` first take a machine-wide lock (`~/Library/Caches/player-harness/audio-run.lock`) so two checkouts never record at once. A busy lock is waited for; a lock whose holder process is gone is reclaimed.

## 3a. Optional parts for lock-screen tests (`--device --lock-tab`)

- **Playlist**: the page provides `playerControl.loadPlaylist(urls)` (a Promise; `state().ready` is true when loaded; `play()` then starts at the first track and the page advances by itself at the end), or reads the list from its own URL parameters (`--page-query 'k=v'` appends them). Without `loadPlaylist` the harness calls `load(first track)`. Test tones: `/media/1` is track 1 (325 s by default, so the automatic switch lands about 20 s after five minutes of continuous play), `/media/2` is track 2 (the full 330 s tone).
- **`state().track`** (optional): the current track index from 0; recorded every second.
- **Media Session**: the page calls `navigator.mediaSession.setActionHandler(...)` as usual. The harness wraps that method before the page's scripts run and only records each action's time and arguments; `playbackState` and `metadata` assignments are recorded too.
- **ManagedMediaSource**: the constructor is wrapped the same way to record creation, `sourceopen` / `sourceended` / `sourceclose` and `startstreaming` / `endstreaming`.

## 4. Minimal implementation (plain `<audio>`)

See `pages/native.html`:

```js
let el = null;
window.playerControl = {
  version: 1, capabilities: { peq: false },
  pageReady: () => true,
  load(url) { el = new Audio(url); el.preload = 'auto'; el.load();
    return new Promise((ok) => el.addEventListener('canplaythrough', ok, { once: true })); },
  play() { return el.play(); },
  pause() { el.pause(); },
  seek(t) { el.currentTime = t; },
  setPeq() { throw new Error('PEQ not supported'); },
  state() { return { ready: el.readyState >= 3, paused: el.paused, currentTime: el.currentTime, duration: el.duration }; }
};
```

## 5. Advice for a real player

- Expose the interface in the test build only.
- Call the same service-layer methods the UI calls; a separate test-only path would test code users never run.
- Compute `state().currentTime` the same way captions and the playhead do (including output-latency compensation), so the measured caption offset means something.
