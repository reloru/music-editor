# Music Editor

A mobile-first MP3 and WAV editor that runs entirely in the browser and is served
from a Cloudflare Worker. Built and tuned for an iPhone 14 Pro Max, but it works
on any modern browser.

Audio never leaves the device. Decoding, editing and encoding all happen in the
phone's own Web Audio stack, so there is no upload, no queue, no account, and no
per-minute cost — the Worker only ships static files.

## What it does

**Editing** — trim to selection, cut, copy, paste, delete, silence, fade in,
fade out, peak normalise, gain in dB, reverse, tape-style speed change, DC offset
removal. Every edit is undoable, and cuts get a 3 ms taper so they do not click.

**Transport** — play, pause, return to start, loop the selection, scrub, and a
playhead that keeps itself on screen while playing.

**Positions** — the playhead and both ends of the selection are readouts you can
type into. They accept `m:ss.cc`, `h:mm:ss.cc` or plain seconds (`83.45`), since
the iOS decimal keypad has no colon key, and take a comma as the decimal
separator. Typing one end of a selection when nothing is selected anchors the
other at the nearest end of the track. **Select all**, at the end of the
selection row, selects the whole track in one tap (it reads "All" on phones
narrower than 390 px, where the full label does not fit beside the two
fields); the same command is the first chip in the tools strip, which is the
one to use in landscape, where the readout is hidden.

**Waveform** — stereo lanes with a peak envelope and an RMS body, a time ruler,
clipping markers, and a peak pyramid behind it so a five-minute track redraws at
60 fps instead of rescanning 26 million samples per frame.

**Effects** — nineteen of them, each ported from the ffmpeg filter it is named
after and each with its own controls: bass shelf, crystalizer, exciter, sub
boost and a telephone band; bit crusher and soft clip; echo, phaser, chorus,
flanger, tremolo and pulsator; Haas, stereo widen and crossfeed; declick, a
noise gate and a parametric EQ for cleaning up a stem. Preview renders the
first eight seconds of the selection and plays it, through the same code Apply
writes with, so what you hear is what you get.

**Clean stem** — one tap: declick then the noise gate, each at its own
defaults, as a single edit. The two things worth trying first on a stem with
scattered clicks or a noisy floor between phrases, before reaching for either
effect's own controls.

Declick is the one effect that reads real audio from outside the selection —
never writing there — because its reconstruction needs a run-up of real signal
to reach full level before the selection starts; without it, the first
stretch of *any* declicked audio fades in from near-silence, which is provably
true of ffmpeg's own filter and not just this port (see the comment on
`declick` in `effects.ts`). A "hollow pipe" or metallic ring, the other
common stem artefact, is comb filtering from phase cancellation during
separation — there is no reliable automatic fix for an unknown delay and
phase, so the parametric EQ exists to let that resonance be found and pulled
down by ear instead.

**Export** — MP3 at 128/192/256/320 kbps (encoded in a Web Worker so the UI stays
live) or WAV at 16-bit, 24-bit or 32-bit float. Export the whole track or just
the selection, then hand it to the iOS share sheet, download it, or turn it into
a link.

## Built for the phone

- One-finger drag selects, one-finger tap moves the playhead, two-finger pinch
  zooms and two-finger drag pans — the gesture set phone audio apps already use.
- A one-finger drag in the top 44 px of the waveform pans as well, so getting to
  another part of a long file does not need a second finger. 44 px is the same
  tap minimum every button in the app is held to.
- Holding a selection drag within 36 px of either edge scrolls the viewport at a
  rate proportional to how far into the zone the finger is, which is what makes a
  selection longer than one screenful possible at all.
- Selection edges have a 22 px grab zone and the nearer edge wins, so a narrow
  selection does not drag from the wrong end. Every control is at least a 44 pt
  tap target. An end-to-end test asserts this so it cannot regress.
- Undo and redo restore the selection, the playhead and the zoom level along with
  the audio, so walking an edit back leaves the screen where it was.
- `viewport-fit=cover` plus safe-area insets: the header clears the Dynamic
  Island and the transport clears the home indicator.
- Declares a `playback` audio session, so the editor stays audible with the
  ring/silent switch on.
- Leaving the app and coming back does not leave Play silent. When iOS
  interrupts the audio context, or brings it back reporting `running` with a
  clock that no longer moves, the transport stops where it was and the next tap
  starts a fresh context. Resuming the old one is not enough: WebKit parks
  `resume()` on a context whose media session is still interrupted, which after
  a trip to the background may last indefinitely. The decoded track is reused,
  since an AudioBuffer belongs to no context.
- Opening a file never waits on the audio context being allowed to start.
  `resume()` on a context that may not start is specified to leave its promise
  pending rather than reject it, so awaiting one outside a user gesture hangs
  indefinitely; decoding uses a suspended context instead, and the first touch
  after that starts the transport.
- Add to Home Screen runs it standalone, and a service worker caches the app
  shell so it opens with no signal.
- When the page goes to the background it snapshots the current buffer to
  IndexedDB, so a tab that iOS discards mid-edit comes back where you left it.
- 49 KB of JavaScript for the editor (15 KB gzipped); the 165 KB MP3 encoder is
  only fetched when you actually export an MP3.
- The waveform renders to an off-screen canvas that is reused while the audio and
  the zoom level hold still, so dragging a selection costs one blit plus two
  overlays instead of thousands of individual fills.

## Getting started

```bash
npm install
npm run dev          # http://localhost:5173
```

To exercise the Worker routes as well, build first and run Wrangler:

```bash
npm run build
npm run cf:dev
```

### Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Vite dev server with hot reload |
| `npm run build` | Production build into `dist/` |
| `npm run build:probe` | Build into `dist-probe/` with the gesture harness hook |
| `npm run typecheck` | Typechecks the app, the Worker and the tooling |
| `npm test` | Unit tests (DSP, WAV, peaks, history, undo, gestures, Worker) |
| `npm run test:e2e` | Playwright suite in Chromium at iPhone 14 Pro Max size |
| `npm run icons` | Regenerates `public/icons` from `scripts/generate-icons.mjs` |
| `npm run deploy` | Builds and deploys with Wrangler |

## Deploying to Cloudflare

Pushes to `main` deploy through `.github/workflows/deploy.yml`, which needs two
repository secrets:

| Secret | Where it comes from |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | An API token with the **Edit Cloudflare Workers** template |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard → Workers & Pages → Account ID |

To deploy by hand instead:

```bash
npx wrangler login
npm run deploy
```

The Worker is configured with
[static assets](https://developers.cloudflare.com/workers/static-assets/) and
`run_worker_first = ["/api/*", "/s/*"]`, so page loads and JS/CSS requests are
served straight from Cloudflare's edge and never invoke the Worker. Caching and
security headers come from `public/_headers`.

### Optional: share links

Everything works with no bindings at all. If you also want the **Create link**
button — which uploads one exported clip and returns a short URL — create a
bucket and uncomment the `[[r2_buckets]]` block in `wrangler.toml`:

```bash
npx wrangler r2 bucket create music-editor-shares
```

Then add a lifecycle rule so shared clips are deleted after they expire; the
Worker stores an `expiresAt` and refuses to serve stale objects, but R2's own
rule is what actually reclaims the storage. Adjust the window with the
`SHARE_TTL_SECONDS` and `SHARE_MAX_BYTES` vars in `wrangler.toml`.

Without the binding, `/api/share` returns 501 and the button stays hidden.

## How it fits together

```
index.html            markup for the whole UI; the app queries it, never builds it
src/main.ts           entry point and service worker registration
src/editor.ts         the document: audio, selection, viewport, history, transport
src/ui/app.ts         binds DOM controls to editor commands
src/ui/waveform.ts    canvas rendering and every touch gesture
src/audio/pcm.ts      the in-memory audio type and helpers
src/audio/dsp.ts      every destructive edit, as pure functions
src/audio/effects.ts  the ffmpeg filter ports, same shape as dsp.ts
src/audio/effect-registry.ts  each effect's controls; the sheet builds itself from it
src/audio/biquad.ts   biquad design and evaluation, shared by the effects
src/audio/wav.ts      WAV writing, and reading for formats Safari refuses
src/audio/peaks.ts    the min/max/RMS pyramid the waveform draws from
src/audio/engine.ts   playback, and the iOS audio-session handling
src/audio/export.ts   WAV writing and MP3 worker orchestration
src/audio/offline.ts  edits that use OfflineAudioContext (speed, resampling)
src/workers/          the MP3 encoder worker
src/storage/session.ts IndexedDB snapshot for tab-eviction recovery
worker/index.ts       the Cloudflare Worker
```

The editing core is deliberately plain data: a `Pcm` is a sample rate and one
`Float32Array` per channel, and every edit is a pure function from `Pcm` to
`Pcm`. That is what makes undo a matter of keeping the previous reference, and
what lets the whole edit surface be tested in Node with no browser involved.

Samples are left unclamped between edits, so a boost followed by a normalise
recovers cleanly instead of baking in clipping; the waveform flags anything over
full scale, and clamping happens once, at export.

## Testing

```bash
npm test          # 328 unit tests
npm run test:e2e  # 29 end-to-end tests in a real browser
```

The end-to-end suite drives the built app in Chromium at 430 × 932 with touch
input and a 3× device pixel ratio. It opens a generated WAV, drags a selection
across the canvas, trims and undoes, cuts and pastes, plays, exports both a real
WAV and a real MP3, and checks the bytes that come back.

Point it at the real Worker — CSP headers and all — with:

```bash
npm run build && npm run cf:dev          # in one terminal
E2E_BASE_URL=http://127.0.0.1:8787 npm run test:e2e
```

### Effects, checked against ffmpeg

Reading a filter's source and rewriting it is not proof that the rewrite is the
same filter, so `test/effects-ffmpeg.test.ts` runs the real one. It pipes the
same samples through `ffmpeg -af <filter>` with the same options and compares
the output sample for sample, across every effect's defaults and dozens of
further settings covering the modes, curves and branches the defaults never
reach — including a mid-file selection compared against ffmpeg run on the
same excerpt, which is what validates `declick`'s context-reading design.

Install ffmpeg and it runs; without it on `PATH` the suite skips itself, so CI
stays green and `test/effects.test.ts` carries the rest. `EFFECT_DIFF=1` prints
the measured divergence per case.

```bash
EFFECT_DIFF=1 npx vitest run test/effects-ffmpeg.test.ts
```

Most come back bit-identical; the worst case is 1.1 × 10⁻⁶, which is float32
rounding on both sides. It has already earned its keep three times over: a
table sized with `Math.round` where ffmpeg uses `lrint` (a sample of drift per
cycle in tremolo); a missing branch for negative crystalizer intensities,
where ffmpeg dispatches on the sign to an inverse recursion that feeds its own
output back rather than the input; and, in `declick`, phantom left-context
windows that mixed real audio with synthetic zero-padding at a true file
boundary — a window ffmpeg's own reconstruction never computes, since it has
no window before its first one, caught at 0.42 absolute divergence on a
whole-track comparison and fixed by clamping the context to whatever real
audio actually exists. None of the three were visible in a reading of the
source.

Where a chain in that file names `precision=f64`, it is because ffmpeg's biquads
pick their working precision from the input format; matching it makes the
comparison bit-exact rather than merely close.

### Touch, layout and drag harnesses

Three scripts in `tools/` cover things unit tests cannot see: what multi-touch
actually does, whether anything is off-screen on a narrow phone, and how long a
frame takes while a selection is being dragged. Each takes `BASE` (defaults to
`127.0.0.1:4321`, or `4325` for the gesture probe) and `AUDIO`, and each
generates its own test WAV on first run via `tools/fixture.mjs`.

```bash
npm run build && npx http-server dist -p 4321       # or any static server
node tools/layout-check.mjs                          # 7 viewports, 320px to landscape
THROTTLE=6 node tools/drag-bench.mjs                 # ms/frame under CPU throttling

npm run build:probe && npx http-server dist-probe -p 4325
node tools/gesture-probe.mjs                         # 6 multi-touch behaviours
```

`gesture-probe.mjs` dispatches real multi-touch through CDP, because Playwright's
touch API only taps. It reads the viewport range and the selection from
`window.__app`, which exists **only** in the `probe` build mode — `MODE` is a
compile-time constant, so the hook is dropped from the production bundle rather
than shipped behind a runtime check. The six checks are: a rotating pinch does
not zoom, the finger still down keeps control when the other lifts, grabbing a
handle moves the nearer edge, holding a drag at the edge scrolls the viewport, a
one-finger drag in the top strip pans without disturbing the selection, and undo
restores the selection along with the audio.

`layout-check.mjs` fails on any control whose box falls outside the window, which
is how a 320 px regression shows up: `body` is fixed with hidden overflow, so
anything past the right edge is not merely awkward, it is unreachable.

## Known limits

- Decoding uses the phone's own decoder, which can return less than the whole
  file without an error. Every decode is checked against the length the file
  itself describes: the WAV header, a count of every MP3 frame, or the MP4
  movie header. A WAV that comes back short is re-read with the built-in WAV
  reader in full; a short MP3 or M4A still opens, with a message giving how
  much was decoded out of how much.
- Undo history is capped by both entry count and total bytes (160 MB and 12
  entries by default), because a five-minute stereo buffer is roughly 115 MB and
  iOS will kill a tab that grows too far. Redo states are dropped before undo
  states, and at least one undo step is always kept.
- Session snapshots are skipped above ~64 MB; past that, writing during
  `pagehide` is slower than the eviction it is meant to survive.
- Speed change moves pitch with it, like tape. There is no time-stretch.
- MP3 encoding is pure JavaScript (LAME), so it is roughly real-time-ish on a
  phone. Progress is reported while it runs.

## Licence

MIT — see [LICENSE](LICENSE).
