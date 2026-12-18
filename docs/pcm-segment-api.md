# PCM segment API v1

The engine can play a track in two ways: decode the whole file in the browser (`{ url }` playlist items; fine for short files and the test tone, about 1.4 GB of float32 per hour of 48 kHz stereo), or fetch decoded PCM from a server by frame range (`{ pcm }` items). This document is the contract for the second path: what the engine (`engine/src/sources.js`) sends and what it relies on in the answers.

A reference implementation is in [`engine/tools/pcm-local.mjs`](../engine/tools/pcm-local.mjs). It serves 48 kHz WAV files, has no authentication, and is what the demo (`npm run demo`) and the harness's `--source pcm` use. A production server would decode compressed formats; the rules for doing that sample-exactly are summarised under "Timeline" below.

## Requests

```
GET {base}/info?rate=48000
GET {base}?start=<frame>&frames=<n>&rate=48000&channels=2&format=s16le|f32le[&version=<info.version>]
```

`{base}` is the `pcm` value of the playlist item, for example `/api/v1/files/12/pcm`. The engine sends requests with `credentials: 'same-origin'`; authentication is up to the deployment.

- `start` is a non-negative integer and `frames` a positive integer, both in output frames at 48 kHz. v1 supports `rate=48000` only (other rates: 400). `channels` must be 2: a mono source is duplicated to both channels, not mixed down.
- `format`: `s16le` (default; saturating quantisation) or `f32le` (finite values above full scale are kept). The engine uses `s16le` unless constructed with `pcm: { format: 'f32le' }`.
- At most 60 s (2,880,000 frames) per request. The engine asks for 2 s segments when it is waiting for audio (start, after a seek) and 10 s otherwise; when `info` gives `anchor_frames`, segment ends are aligned to it.
- The engine always puts `version` in segment URLs, so the browser may cache them for a long time.

## `info` response (200, JSON)

```json
{
  "version": "opaque-content-and-decoder-version",
  "rate": 48000,
  "channels": 2,
  "total_frames": 480000,
  "source": { "codec": "aac", "sample_rate": 48000, "channels": 2, "duration": 10 },
  "gapless": { "applied": true, "basis": "container-and-codec-metadata" },
  "precision": "validated-output-frame-grid",
  "sample_equivalence": "aac-fixed-anchor",
  "anchor_frames": 192000
}
```

| Field | Engine use |
|---|---|
| `version` | Opaque. Changes whenever the source content or the decoding changes. Put into every segment URL. |
| `total_frames` | The exact track length in output frames. The engine uses it as the duration instead of any container estimate, so it must be an exact count, never a rounded guess. |
| `anchor_frames` | Optional. If the server decodes in fixed blocks of this many frames, the engine aligns 10 s segment ends to them. |
| other fields | Informational (the reference server reports `codec: "pcm"`, `gapless.applied: false`). |

## Segment response (200)

The body is interleaved little-endian stereo PCM, `Content-Length` = frames × 2 × bytes per sample, no content encoding. A request that runs past the end returns a short segment (no zero padding).

| Header | Meaning |
|---|---|
| `X-PCM-Start-Frame` | the requested `start` (the engine checks it) |
| `X-PCM-Frames` | frames actually returned |
| `X-PCM-Total-Frames` | exact total frames |
| `X-PCM-Rate`, `X-PCM-Channels`, `X-PCM-Format` | 48000, 2, the format |
| `X-PCM-Version` | same as `info.version` |
| `X-PCM-Concealed-Frames` | frames the server filled with silence for an undecodable stretch (0 normally); the engine logs it |
| `X-PCM-Clipped-Samples` | samples saturated by `s16le` quantisation |
| `ETag` | strong, built from version and request parameters; `If-None-Match` gives 304 |
| `Cache-Control` | `private, max-age=86400, immutable` for URLs with a matching `version`; `private, no-cache` for `info` and unversioned URLs |
| `Server-Timing` | optional; the engine records `pcm-total`, `pcm-info`, `pcm-decode`, `pcm-publish`, `pcm-cache` and proxy entries in its trace when present |

Cross-origin servers must list these headers in `Access-Control-Expose-Headers`.

## Errors

Error bodies are JSON `{ "error": "<message>", "code": "<stable code>" }` with `Cache-Control: no-store`.

| Status, code | Meaning | Engine behaviour |
|---|---|---|
| 400 `invalid_pcm_parameters` | bad integers, unsupported parameters, more than 60 s | stops and reports the error, never skips the stretch |
| 401 / 403, 404 `file_unavailable` | not authenticated, or no such file | same |
| 422 `pcm_unsupported` | the source cannot be played (definitive) | same: stops before the bad stretch with `state().error = 'pcm_unsupported'`, no further requests |
| 409 `pcm_source_changed` | the file changed, or `version` is stale | on a segment: reads `info` again and reopens at the current position (`sourcechanged` event); on `info`: retried once at once, a second 409 is final |
| 416 `pcm_range_unsatisfiable` | `start >= total_frames`; carries `X-PCM-Total-Frames` | on a segment: handled like 409 (the length changed) |
| 503 `pcm_preparing` | the server is still indexing the file (first access); `Retry-After: 1` | waits and retries, emits `preparing`; an `info` read gives up after `pcm.infoRetryMaxMs` (30 s) |
| 503 `pcm_busy`, `pcm_timeout`; 500, 502, 504 | temporary; 503 carries `Retry-After` | retries (Retry-After for 503, back-off up to 8 s otherwise; status `buffering`, `retrying: true`) |

Network failures are retried like 5xx. At most two segment requests are in flight across all tracks; the next track may use one of them, the other is always kept for the playing track.

## Timeline

Frame 0 is the first decoded output sample after the codec and container trimming (encoder priming, edit lists, Opus pre-skip, gapless metadata). Without reliable delay information a server must not guess an encoder delay. Consecutive tracks cut from one timeline then join without a gap or overlap, which is what the harness's playlist checks measure.

A server that decodes compressed sources in fixed blocks (for example 4 s, `anchor_frames: 192000`) and only slices those blocks makes the bytes of a range independent of how the requests were split, their order, or cache state. That property is what makes the engine's re-fetch after a seek or a PEQ change splice without a step.

The reference server reads uncompressed 48 kHz WAV, so its `total_frames` is the WAV frame count and every range is sample-exact by construction. The harness's PCM server wrapper (`harness/lib/backend.mjs`) first converts other inputs to 48 kHz WAV with ffmpeg; that conversion is not a gapless-aware production decoder.

## Origin

The original private server for this contract also handled authentication, indexing compressed files, caches and decoder versioning; those parts are not in this repository. This document keeps only what a client can observe.
