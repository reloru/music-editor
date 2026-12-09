# Music Editor

Mobile-first MP3/WAV editor. Everything runs in the browser; the Cloudflare
Worker serves static assets plus the optional `/api/*` and `/s/*` share routes.
See `README.md` for the feature list and architecture.

## Checks

Run all of these before merging; CI (`.github/workflows/ci.yml`) runs the same.

```bash
npm ci
npm run typecheck     # app, Worker and tooling tsconfigs
npm test              # vitest unit tests
npm run build
npm run test:e2e -- --trace off   # Playwright, Chromium at 430 × 932 with touch
```

- `playwright.config.ts` uses `/opt/pw-browsers/chromium` when it exists, so the
  e2e suite runs in a cloud session with no browser download.
- The scripts in `tools/` (`layout-check.mjs`, `drag-bench.mjs`,
  `gesture-probe.mjs`) call `chromium.launch()` with no path. In a cloud session,
  run a copy with `executablePath: '/opt/pw-browsers/chromium'` against a
  `npx vite preview --port 4321` of the build.
- `test/effects-ffmpeg.test.ts` skips itself unless `ffmpeg` is on `PATH`.

## Deploy

- Merging to `main` deploys: `.github/workflows/deploy.yml` typechecks, tests,
  builds, then runs `wrangler deploy` with the `CLOUDFLARE_API_TOKEN` and
  `CLOUDFLARE_ACCOUNT_ID` secrets.
- Live at https://music-editor.reloru.workers.dev
- Changes land through a PR, squash-merged after CI passes.

## Conventions

- `index.html` holds all markup; `src/ui/app.ts` queries it and does not build
  it, except the effect sheets, which are generated from
  `src/audio/effect-registry.ts`.
- Any element with `data-command="…"` is wired to `App.runCommand` by
  `bindTools`; `data-action="…"` goes to the transport handler. Adding a button
  for an existing command needs markup only.
- Edits are pure functions from `Pcm` to `Pcm` (`src/audio/dsp.ts`,
  `src/audio/effects.ts`); undo keeps the previous reference.
- Every control is at least 44 × 44 px, and the layout must fit 320 px wide with
  no page scroll. The e2e suite and `tools/layout-check.mjs` both check this.
- The readout rows are hidden in phone landscape (`max-height: 480px`), so
  anything placed only there is unavailable in landscape.
- Anything that starts audio calls `AudioEngine.ensureContext()` from the tap,
  before its first `await`: that is where a context iOS interrupted gets
  replaced, and creating or resuming one needs the gesture.
- `src/audio/media-length.ts` reads a file's length from its own structure;
  `decode.ts` compares the platform decode against it. `test/media-length.test.ts`
  builds real 8:28 files with ffmpeg and skips without it.
- Effects are ports of ffmpeg filters and are compared against real ffmpeg
  output in `test/effects-ffmpeg.test.ts`.
