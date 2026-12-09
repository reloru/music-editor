/**
 * Playback.
 *
 * Web Audio has no notion of a transport, so this class keeps one: it maps the
 * context clock onto a position inside the buffer, and rebuilds the (one-shot)
 * source node on every start. The iOS-specific handling — creating the context
 * lazily, resuming it after an interruption, and declaring a playback audio
 * session so the ring/silent switch does not mute the editor — lives here too.
 */
import type { Pcm } from './pcm';
import { toAudioBuffer } from './decode';

export type EngineState = 'stopped' | 'playing';

/** How long `ensureContext` waits for a resume that may never settle. */
const RESUME_TIMEOUT_MS = 400;

/** How long `checkAfterReturn` watches the context clock for movement. */
const CLOCK_PROBE_MS = 300;

export interface PlayOptions {
  from: number;
  to?: number | null;
  loop?: boolean;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private source: AudioBufferSourceNode | null = null;
  private buffer: AudioBuffer | null = null;

  private startedAt = 0;
  private startOffset = 0;
  private loopRegion: { start: number; end: number } | null = null;
  private state: EngineState = 'stopped';
  private pausedAt = 0;

  /** A one-shot audition source; see `playPreview`. */
  private preview: AudioBufferSourceNode | null = null;

  /** Whether the current context has ever reached `running`. */
  private contextHasRun = false;
  /** Set when the context reports `running` but its clock has stopped. */
  private contextStale = false;

  onStateChange: ((state: EngineState) => void) | null = null;
  /** Fires when a preview reaches its end on its own, or is cut off by the system. */
  onPreviewEnd: (() => void) | null = null;
  /**
   * Fires when the system takes audio away mid-playback and the engine stops
   * the transport itself, with the position it stopped at in seconds.
   */
  onInterrupted: ((seconds: number) => void) | null = null;

  /**
   * The AudioContext, created on first use and left in whatever state it is in.
   *
   * Everything that is not playback goes through here rather than through
   * `ensureContext`, because none of it needs a *running* context: decoding a
   * file and building an AudioBuffer both work while the context is suspended.
   *
   * The distinction is load-bearing. Per the Web Audio API's `resume()`
   * algorithm, a context that is "not allowed to start" — which on iOS means
   * outside a user gesture — has the promise appended to
   * `[[pending resume promises]]` and the remaining steps aborted, so it is
   * neither resolved nor rejected until a gesture arrives. Awaiting that from
   * the file-open path is why opening a track used to sit under "Opening…"
   * until the user tapped Open a second time, and why the second tap then
   * finished it instantly: the tap was the gesture that settled the first
   * promise.
   */
  acquireContext(): AudioContext {
    return this.createContextIfNeeded();
  }

  /**
   * Creates the context and tries to start it. Only ever await this from inside
   * a user gesture; see `acquireContext` for what happens otherwise. The race
   * is the backstop for the paths that reach here indirectly — a `seek()`
   * during playback, say — so the worst case is audio that stays silent until
   * the next tap rather than a caller that never returns.
   *
   * The check is `!== 'running'`, not `=== 'suspended'`. Safari has a third,
   * non-standard state — `interrupted` — that it moves a context into after a
   * phone call, a system dialog, or (per WebKit bug 263627 and multiple open
   * issues against the Web Audio spec and Tone.js) coming back from the
   * background; `resume()` on an interrupted context has been reported to
   * work once actually called. Gating on `=== 'suspended'` alone, as this did,
   * means `interrupted` never reaches `resume()` at all — the exact bug
   * reported against Tone.js's own context wrapper, and, on this project, the
   * likely reason playback stopped producing sound or advancing the clock
   * after the editor sat unresponsive for several minutes running Declick on
   * a long track: an interruption during that stretch is far more likely than
   * during any of this app's other, near-instant operations.
   *
   * Resuming is still not always enough, which is why a context that has run
   * before and stopped is replaced rather than resumed. In WebKit's
   * `AudioContext::resume`, when the context's media session is still
   * interrupted once the destination restarts, the state is set back to
   * `interrupted` and the promise is parked until the session reports
   * `running` again — which, after the page has been in the background, may
   * never happen. A context created and resumed inside a gesture has a fresh
   * media session and starts. Everything that matters survives the swap: an
   * AudioBuffer belongs to no context, so the decoded track is reused as is.
   *
   * The replacement and the `resume()` both happen before the first `await`,
   * because that is the part of this method that runs inside the caller's tap.
   */
  async ensureContext(): Promise<AudioContext> {
    let ctx = this.createContextIfNeeded();
    if (ctx.state === 'running' && !this.contextStale) {
      this.contextHasRun = true;
      return ctx;
    }
    if (this.contextStale || this.contextHasRun) ctx = this.replaceContext();
    if (ctx.state !== 'running') {
      await Promise.race([
        ctx.resume().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, RESUME_TIMEOUT_MS)),
      ]);
    }
    return ctx;
  }

  /** True when the next `ensureContext` will replace the context rather than resume it. */
  get needsNewContext(): boolean {
    const ctx = this.ctx;
    if (!ctx) return false;
    return this.contextStale || (this.contextHasRun && ctx.state !== 'running');
  }

  /**
   * Run when the page becomes visible again. A context can come back from the
   * background reporting `running` while its clock no longer moves, which is
   * silent playback with no state change to catch. So this watches the clock
   * briefly, and if it is stopped — or the context is not running at all —
   * stops the transport where it is and marks the context for replacement on
   * the next tap. It never replaces the context itself: outside a gesture, the
   * new one could not start.
   */
  async checkAfterReturn(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || !this.contextHasRun) return;

    const before = ctx.currentTime;
    if (ctx.state === 'running') {
      await new Promise<void>((resolve) => setTimeout(resolve, CLOCK_PROBE_MS));
      if (ctx !== this.ctx) return;
      if (ctx.state === 'running' && ctx.currentTime > before) return;
    }
    this.contextStale = true;
    this.haltForInterruption();
  }

  private createContextIfNeeded(): AudioContext {
    return this.ctx ?? this.installContext();
  }

  private installContext(): AudioContext {
    const Ctor: typeof AudioContext =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctor({ latencyHint: 'interactive' });
    const gain = ctx.createGain();
    gain.connect(ctx.destination);
    this.ctx = ctx;
    this.gain = gain;
    this.contextHasRun = ctx.state === 'running';
    this.contextStale = false;
    ctx.onstatechange = () => this.handleContextState(ctx);
    configureAudioSession();
    return ctx;
  }

  private replaceContext(): AudioContext {
    const old = this.ctx;
    this.haltForInterruption();
    if (old) old.onstatechange = null;
    this.ctx = null;
    this.gain = null;
    const ctx = this.installContext();
    void old?.close().catch(() => undefined);
    return ctx;
  }

  private handleContextState(ctx: AudioContext): void {
    if (ctx !== this.ctx) return;
    if (ctx.state === 'running') {
      this.contextHasRun = true;
      return;
    }
    // A call, another app taking audio, or the page going to the background.
    // A suspended context's clock stops too, so the position is still right.
    this.haltForInterruption();
  }

  /**
   * Stops the transport and any preview because the system took audio away,
   * keeping the position, so the UI offers Play again instead of showing a
   * transport that claims to run while nothing is heard.
   */
  private haltForInterruption(): void {
    if (this.preview) {
      this.stopPreview();
      this.onPreviewEnd?.();
    }
    if (this.state !== 'playing') return;
    const position = this.currentTime;
    this.stopSource();
    this.pausedAt = position;
    // Before the state change, so listeners re-reading the document on that
    // change already see the playhead where playback stopped.
    this.onInterrupted?.(position);
    this.setState('stopped');
  }

  get context(): AudioContext | null {
    return this.ctx;
  }

  get sampleRate(): number {
    return this.ctx?.sampleRate ?? 48000;
  }

  get isPlaying(): boolean {
    return this.state === 'playing';
  }

  get duration(): number {
    return this.buffer?.duration ?? 0;
  }

  /** Swaps in freshly edited audio, keeping the playhead where it was. */
  setPcm(pcm: Pcm | null): void {
    const wasPlaying = this.state === 'playing';
    const position = this.currentTime;
    this.pause();

    if (!pcm) {
      this.buffer = null;
      this.pausedAt = 0;
      return;
    }

    // Building an AudioBuffer needs a context but not a running one, so this
    // works before the user's first gesture has unlocked audio.
    this.buffer = toAudioBuffer(pcm, this.createContextIfNeeded());
    this.pausedAt = Math.min(position, this.buffer.duration);
    if (wasPlaying) void this.play({ from: this.pausedAt });
  }

  /** Position of the playhead in seconds. */
  get currentTime(): number {
    if (this.state !== 'playing' || !this.ctx) return this.pausedAt;

    const elapsed = this.ctx.currentTime - this.startedAt;
    let position = this.startOffset + elapsed;

    if (this.loopRegion) {
      const { start, end } = this.loopRegion;
      const span = end - start;
      if (span > 0 && position >= end) {
        position = start + ((position - start) % span);
      }
    }
    return Math.min(position, this.duration);
  }

  async play(options: PlayOptions): Promise<void> {
    const ctx = await this.ensureContext();
    if (!this.buffer || !this.gain) return;

    this.stopSource();

    const loop = Boolean(options.loop && options.to != null && options.to > options.from);
    const source = ctx.createBufferSource();
    source.buffer = this.buffer;
    source.connect(this.gain);

    const from = clamp(options.from, 0, this.buffer.duration);
    const to = options.to != null ? clamp(options.to, 0, this.buffer.duration) : null;

    if (loop && to != null) {
      source.loop = true;
      source.loopStart = from;
      source.loopEnd = to;
      this.loopRegion = { start: from, end: to };
      source.start(0, from);
    } else {
      this.loopRegion = null;
      const span = to != null && to > from ? to - from : undefined;
      source.start(0, from, span);
    }

    source.onended = () => {
      // A manual stop() clears this.source first, so reaching here means the
      // region really did play out.
      if (this.source === source) {
        this.source = null;
        this.pausedAt = to ?? this.duration;
        this.setState('stopped');
      }
    };

    this.source = source;
    this.startedAt = ctx.currentTime;
    this.startOffset = from;
    this.setState('playing');
  }

  /**
   * Plays a standalone buffer once, outside the transport.
   *
   * Used to audition an effect before it is written to the document. It stops
   * the transport first rather than mixing with it — hearing the dry track
   * under the wet preview would defeat the point — and it leaves the playhead,
   * the loop region and the engine's own state untouched, so the transport
   * carries on from where it was afterwards.
   */
  async playPreview(pcm: Pcm): Promise<void> {
    const ctx = await this.ensureContext();
    if (!this.gain) return;
    this.pause();
    this.stopPreview();

    const source = ctx.createBufferSource();
    source.buffer = toAudioBuffer(pcm, ctx);
    source.connect(this.gain);
    source.onended = () => {
      if (this.preview === source) {
        this.preview = null;
        this.onPreviewEnd?.();
      }
    };
    this.preview = source;
    source.start(0);
  }

  stopPreview(): void {
    const source = this.preview;
    if (!source) return;
    this.preview = null;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // Already stopped; nothing to do.
    }
    source.disconnect();
  }

  get isPreviewing(): boolean {
    return this.preview != null;
  }

  /** Stops and leaves the playhead where it landed. */
  pause(): void {
    if (this.state !== 'playing') return;
    const position = this.currentTime;
    this.stopSource();
    this.pausedAt = position;
    this.setState('stopped');
  }

  /** Stops playback and returns the playhead to `position`. */
  stopAt(position = 0): void {
    this.stopSource();
    this.pausedAt = clamp(position, 0, this.duration);
    this.setState('stopped');
  }

  seek(seconds: number): void {
    const target = clamp(seconds, 0, this.duration);
    if (this.state === 'playing') {
      const region = this.loopRegion;
      void this.play({ from: target, to: region?.end ?? null, loop: Boolean(region) });
    } else {
      this.pausedAt = target;
    }
  }

  setVolume(value: number): void {
    if (this.gain && this.ctx) {
      this.gain.gain.setTargetAtTime(clamp(value, 0, 1), this.ctx.currentTime, 0.01);
    }
  }

  private stopSource(): void {
    if (!this.source) return;
    const source = this.source;
    this.source = null;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // Already stopped; nothing to do.
    }
    source.disconnect();
  }

  private setState(state: EngineState): void {
    if (this.state === state) return;
    this.state = state;
    this.onStateChange?.(state);
  }
}

/**
 * Safari 16.4+ exposes an audio session type. Declaring `playback` keeps the
 * editor audible when the hardware mute switch is on, which is what anyone
 * editing audio on a phone expects.
 */
function configureAudioSession(): void {
  const session = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (session) {
    try {
      session.type = 'playback';
    } catch {
      // Not fatal: playback still works, it just respects the mute switch.
    }
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
