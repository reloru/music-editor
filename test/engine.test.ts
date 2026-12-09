/**
 * How `AudioEngine` copes with iOS taking audio away.
 *
 * Two failure modes are pinned here. First, Safari's non-standard
 * `interrupted` state: gating a resume on `state === 'suspended'` skipped it
 * (WebKit bug 263627, and open issues against the Web Audio spec and Tone.js).
 * Second, the one behind "leave the app, come back, press play, hear nothing":
 * in WebKit's `AudioContext::resume`, a context whose media session is still
 * interrupted is put back into `interrupted` and its promise parked until the
 * session ends, which after a trip to the background may never happen. So a
 * context that has run before and stopped is replaced from inside the tap,
 * not resumed. `StubContext.resumeStarts = false` models a `resume()` that is
 * not allowed to start (or never settles), which is the case that matters.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioEngine } from '../src/audio/engine';
import { createPcm } from '../src/audio/pcm';
import { Editor } from '../src/editor';
import { encodeWav } from '../src/audio/wav';

type State = 'suspended' | 'running' | 'interrupted' | 'closed';

class StubAudioBuffer {
  private readonly data: Float32Array[];
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  get duration(): number {
    return this.length / this.sampleRate;
  }
  getChannelData(index: number): Float32Array {
    return this.data[index];
  }
}

class StubSource {
  buffer: StubAudioBuffer | null = null;
  onended: (() => void) | null = null;
  started = false;
  stopped = false;
  connect(): void {}
  disconnect(): void {}
  start(): void {
    this.started = true;
  }
  stop(): void {
    this.stopped = true;
  }
}

class StubContext {
  static created: StubContext[] = [];
  static initialState: State = 'suspended';
  /** Whether `resume()` gets the context running, or leaves it pending forever. */
  static resumeStarts = true;

  state: State = StubContext.initialState;
  readonly sampleRate = 44100;
  currentTime = 0;
  readonly destination = {};
  onstatechange: (() => void) | null = null;
  resumeCalls = 0;
  closeCalls = 0;
  readonly sources: StubSource[] = [];

  constructor() {
    StubContext.created.push(this);
  }

  /** What the browser does: change state, then fire `statechange`. */
  become(state: State): void {
    this.state = state;
    this.onstatechange?.();
  }

  createBuffer(channels: number, length: number, sampleRate: number): StubAudioBuffer {
    return new StubAudioBuffer(channels, length, sampleRate);
  }
  createGain() {
    return { gain: { setTargetAtTime() {} }, connect() {} };
  }
  createBufferSource(): StubSource {
    const source = new StubSource();
    this.sources.push(source);
    return source;
  }
  resume(): Promise<void> {
    this.resumeCalls++;
    if (!StubContext.resumeStarts) return new Promise(() => {});
    this.become('running');
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.closeCalls++;
    this.state = 'closed';
    return Promise.resolve();
  }
}

const contexts = StubContext.created;

beforeEach(() => {
  contexts.length = 0;
  StubContext.initialState = 'suspended';
  StubContext.resumeStarts = true;
  const globals = globalThis as Record<string, unknown>;
  globals.window = { AudioContext: StubContext };
  globals.requestAnimationFrame = (callback: (time: number) => void) => {
    queueMicrotask(() => callback(0));
    return 0;
  };
});

afterEach(() => {
  vi.useRealTimers();
});

/** An engine holding ten seconds of audio, its context unlocked once. */
async function unlockedEngine(): Promise<{ engine: AudioEngine; first: StubContext }> {
  const engine = new AudioEngine();
  engine.setPcm(createPcm(2, 441000, 44100));
  await engine.ensureContext();
  return { engine, first: contexts[0] };
}

describe('AudioEngine: first unlock', () => {
  it('resumes a context that has never run, whatever it calls its state', async () => {
    StubContext.initialState = 'interrupted';
    const engine = new AudioEngine();
    engine.acquireContext();

    await engine.ensureContext();

    expect(contexts).toHaveLength(1);
    expect(contexts[0].resumeCalls).toBe(1);
    expect(contexts[0].state).toBe('running');
  });

  it('leaves a running, healthy context alone', async () => {
    const { engine, first } = await unlockedEngine();
    await engine.ensureContext();
    expect(contexts).toHaveLength(1);
    expect(first.resumeCalls).toBe(1);
  });
});

describe('AudioEngine: coming back after iOS took audio away', () => {
  it('replaces a context that ran and is now interrupted, inside the tap', async () => {
    const { engine, first } = await unlockedEngine();
    first.become('interrupted');

    // Not awaited: everything a gesture is needed for must already have
    // happened by the time ensureContext first yields.
    const pending = engine.ensureContext();
    expect(contexts).toHaveLength(2);
    expect(contexts[1].resumeCalls).toBe(1);
    expect(first.closeCalls).toBe(1);

    await expect(pending).resolves.toBe(contexts[1]);
    expect(engine.context).toBe(contexts[1]);
    expect(first.resumeCalls, 'the dead context should not be resumed again').toBe(1);
  });

  it('replaces a context that ran and is now suspended', async () => {
    const { engine, first } = await unlockedEngine();
    first.become('suspended');
    await engine.ensureContext();
    expect(contexts).toHaveLength(2);
    expect(engine.context?.state).toBe('running');
  });

  it('plays the same decoded buffer through the new context', async () => {
    const { engine, first } = await unlockedEngine();
    await engine.play({ from: 0 });
    const buffer = first.sources[0].buffer;
    first.become('interrupted');

    await engine.play({ from: 0 });

    const replacement = contexts[1];
    expect(replacement.sources).toHaveLength(1);
    expect(replacement.sources[0].buffer).toBe(buffer);
    expect(replacement.sources[0].started).toBe(true);
    expect(engine.isPlaying).toBe(true);
  });

  it('stops the transport where it was when the context is interrupted mid-play', async () => {
    const { engine, first } = await unlockedEngine();
    const stoppedAt: number[] = [];
    engine.onInterrupted = (seconds) => stoppedAt.push(seconds);
    await engine.play({ from: 2 });

    first.currentTime = 3.5;
    first.become('interrupted');

    expect(engine.isPlaying).toBe(false);
    expect(first.sources[0].stopped).toBe(true);
    expect(stoppedAt).toEqual([5.5]);
    expect(engine.currentTime).toBe(5.5);
  });

  it('ends a preview the system cut off, so its button resets', async () => {
    const { engine, first } = await unlockedEngine();
    let ended = 0;
    engine.onPreviewEnd = () => ended++;
    await engine.playPreview(createPcm(2, 4410, 44100));
    expect(engine.isPreviewing).toBe(true);

    first.become('interrupted');

    expect(engine.isPreviewing).toBe(false);
    expect(ended).toBe(1);
  });

  it('a pointerdown that replaces without starting, then the click that starts it', async () => {
    vi.useFakeTimers();
    const { engine, first } = await unlockedEngine();
    first.become('interrupted');

    // pointerdown: not a user activation for touch, so the new context may not start.
    StubContext.resumeStarts = false;
    const down = engine.ensureContext();
    await vi.advanceTimersByTimeAsync(400);
    await down;
    expect(contexts).toHaveLength(2);
    expect(contexts[1].state).toBe('suspended');

    // click: a real activation. It must resume that context, not replace it again.
    StubContext.resumeStarts = true;
    await engine.ensureContext();
    expect(contexts).toHaveLength(2);
    expect(contexts[1].resumeCalls).toBe(2);
    expect(contexts[1].state).toBe('running');
  });
});

describe('AudioEngine.checkAfterReturn', () => {
  it('marks a context whose clock stopped while it still claims to run', async () => {
    vi.useFakeTimers();
    const { engine, first } = await unlockedEngine();
    await engine.play({ from: 1 });
    first.currentTime = 4;

    const check = engine.checkAfterReturn();
    await vi.advanceTimersByTimeAsync(300);
    await check;

    expect(first.state).toBe('running');
    expect(engine.needsNewContext).toBe(true);
    expect(engine.isPlaying).toBe(false);
    expect(engine.currentTime).toBe(5);

    await engine.ensureContext();
    expect(contexts).toHaveLength(2);
    expect(engine.needsNewContext).toBe(false);
  });

  it('leaves a context alone when its clock is moving', async () => {
    vi.useFakeTimers();
    const { engine, first } = await unlockedEngine();
    await engine.play({ from: 0 });

    const check = engine.checkAfterReturn();
    first.currentTime = 0.3;
    await vi.advanceTimersByTimeAsync(300);
    await check;

    expect(engine.needsNewContext).toBe(false);
    expect(engine.isPlaying).toBe(true);
  });

  it('marks a context that did not come back running', async () => {
    const { engine, first } = await unlockedEngine();
    first.state = 'interrupted';
    await engine.checkAfterReturn();
    expect(engine.needsNewContext).toBe(true);
  });

  it('does nothing before audio has ever been unlocked', async () => {
    const engine = new AudioEngine();
    engine.acquireContext();
    await engine.checkAfterReturn();
    expect(engine.needsNewContext).toBe(false);
  });
});

describe('Editor and an interruption', () => {
  it('keeps the playhead where playback stopped, not where it started', async () => {
    const editor = new Editor();
    // No decodeAudioData on the stub, so this exercises the built-in WAV reader.
    await editor.load(encodeWav(createPcm(2, 441000, 44100), 16), 'ten-seconds.wav');
    expect(editor.totalSamples).toBe(441000);
    editor.seekToSamples(44100);
    await editor.play();
    const context = contexts[0];

    context.currentTime = 2;
    context.become('interrupted');

    expect(editor.playing).toBe(false);
    expect(editor.playhead).toBe(3 * 44100);
  });
});
