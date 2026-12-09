/**
 * Reading a file's length from its own structure, and what decoding does when
 * the platform decoder returns less than that.
 *
 * The ffmpeg cases build real 8:28 files, the length that exposed this, and
 * skip themselves when ffmpeg is not on PATH, like `effects-ffmpeg.test.ts`.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Mp3Encoder } from '@breezystack/lamejs';
import { describe, expect, it } from 'vitest';
import { decodeAudioFile } from '../src/audio/decode';
import { mediaLength } from '../src/audio/media-length';
import { createPcm, duration } from '../src/audio/pcm';
import { encodeWav } from '../src/audio/wav';

const RATE = 44100;

function hasFfmpeg(): boolean {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** MPEG-1 Layer III, 128 kbps, 44.1 kHz, no padding: 417 bytes and 1152 samples a frame. */
function mp3Frame(fill: number): Uint8Array {
  const frame = new Uint8Array(417).fill(fill);
  frame.set([0xff, 0xfb, 0x90, 0x00]);
  return frame;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function id3v2(bodyBytes: number): Uint8Array {
  const tag = new Uint8Array(10 + bodyBytes);
  tag.set([0x49, 0x44, 0x33, 4, 0, 0]);
  tag[6] = (bodyBytes >> 21) & 0x7f;
  tag[7] = (bodyBytes >> 14) & 0x7f;
  tag[8] = (bodyBytes >> 7) & 0x7f;
  tag[9] = bodyBytes & 0x7f;
  // A tag body full of sync-like bytes must still be skipped as a whole.
  tag.fill(0xff, 10);
  return tag;
}

function box(type: string, ...children: Uint8Array[]): Uint8Array {
  const body = concat(...children);
  const out = new Uint8Array(8 + body.length);
  new DataView(out.buffer).setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function mvhd(version: 0 | 1, timescale: number, units: number): Uint8Array {
  const body = new Uint8Array(version === 1 ? 108 : 96);
  const view = new DataView(body.buffer);
  view.setUint8(0, version);
  if (version === 1) {
    view.setUint32(20, timescale);
    view.setBigUint64(24, BigInt(units));
  } else {
    view.setUint32(12, timescale);
    view.setUint32(16, units);
  }
  return box('mvhd', body);
}

describe('mediaLength', () => {
  it('reads a WAV from its data chunk', () => {
    const wav = new Uint8Array(encodeWav(createPcm(2, RATE * 3, RATE), 16));
    expect(mediaLength(wav)).toEqual({ format: 'wav', seconds: 3 });
  });

  it('counts every MP3 frame past an ID3v2 tag, junk and an ID3v1 tag', () => {
    const frames = Array.from({ length: 200 }, (_, i) => mp3Frame(i % 7));
    const junk = new Uint8Array(333).fill(0x55);
    const id3v1 = new Uint8Array(128);
    id3v1.set([0x54, 0x41, 0x47]);
    const file = concat(id3v2(2000), ...frames.slice(0, 120), junk, ...frames.slice(120), id3v1);

    const length = mediaLength(file);
    expect(length?.format).toBe('mp3');
    expect(length?.seconds).toBeCloseTo((200 * 1152) / RATE, 6);
  });

  it('reads a real MP3 from the encoder the app exports with', () => {
    const seconds = 10;
    const left = new Int16Array(RATE * seconds);
    for (let i = 0; i < left.length; i++) left[i] = Math.round(Math.sin(i / 20) * 12000);
    const encoder = new Mp3Encoder(2, RATE, 192);
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < left.length; i += 1152) {
      const part = left.subarray(i, i + 1152);
      chunks.push(new Uint8Array(encoder.encodeBuffer(part, part)));
    }
    chunks.push(new Uint8Array(encoder.flush()));

    const length = mediaLength(concat(...chunks));
    expect(length?.format).toBe('mp3');
    // Encoder delay and padding add a frame or two, never a second.
    expect(length!.seconds).toBeGreaterThanOrEqual(seconds);
    expect(length!.seconds).toBeLessThan(seconds + 0.1);
  });

  it('reads an MP4 movie header, wherever the moov box sits', () => {
    const ftyp = box('ftyp', new Uint8Array(8));
    const mdat = box('mdat', new Uint8Array(1000));
    expect(mediaLength(concat(ftyp, box('moov', mvhd(0, 1000, 508_000)), mdat))).toEqual({
      format: 'mp4',
      seconds: 508,
    });
    expect(mediaLength(concat(ftyp, mdat, box('moov', mvhd(1, 44100, 508 * 44100))))).toEqual({
      format: 'mp4',
      seconds: 508,
    });
  });

  it('returns null rather than guess', () => {
    expect(mediaLength(new Uint8Array(0))).toBeNull();
    const noise = new Uint8Array(50_000);
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 7919) % 251;
    expect(mediaLength(noise)).toBeNull();
    const ogg = concat(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), ...Array.from({ length: 20 }, () => mp3Frame(0)));
    expect(mediaLength(ogg)).toBeNull();
  });
});

/** At least `seconds`, plus at most the frames that encoder delay, padding and a Xing frame add. */
function expectAbout(actual: number, seconds: number, slack = 0.1): void {
  expect(actual).toBeGreaterThanOrEqual(seconds - 0.01);
  expect(actual).toBeLessThan(seconds + slack);
}

describe.skipIf(!hasFfmpeg())('mediaLength on real 8:28 files from ffmpeg', { timeout: 120_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'media-length-'));
  const make = (name: string, args: string[]): Uint8Array => {
    const path = join(dir, name);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=508', '-ac', '2', '-ar', '44100', ...args, path]);
    return new Uint8Array(readFileSync(path));
  };

  it('VBR MP3', () => {
    const length = mediaLength(make('vbr.mp3', ['-c:a', 'libmp3lame', '-q:a', '4']));
    expect(length?.format).toBe('mp3');
    expectAbout(length!.seconds, 508);
  });

  it('CBR MP3 with no Xing header', () => {
    const length = mediaLength(make('cbr.mp3', ['-c:a', 'libmp3lame', '-b:a', '192k', '-write_xing', '0']));
    expectAbout(length!.seconds, 508);
  });

  it('MP3 whose Xing header understates its length', () => {
    // Two encodes back to back: the first one's Xing header still claims only
    // its own frames, which is the kind of header a decoder can stop early on.
    const first = make('first.mp3', ['-c:a', 'libmp3lame', '-q:a', '4']);
    const second = make('second.mp3', ['-c:a', 'libmp3lame', '-q:a', '4', '-write_xing', '0', '-id3v2_version', '0']);
    const joined = join(dir, 'joined.mp3');
    writeFileSync(joined, concat(first, second));
    const length = mediaLength(new Uint8Array(readFileSync(joined)));
    expectAbout(length!.seconds, 1016, 0.2);
  });

  it('M4A', () => {
    const length = mediaLength(make('track.m4a', ['-c:a', 'aac', '-b:a', '128k']));
    expect(length?.format).toBe('mp4');
    expectAbout(length!.seconds, 508);
  });
});

/** A context whose decoder hands back only the first `keepSeconds` of anything. */
function truncatingContext(keepSeconds: number): BaseAudioContext {
  return {
    decodeAudioData: async () => {
      const length = Math.round(keepSeconds * RATE);
      const data = [new Float32Array(length), new Float32Array(length)];
      return {
        numberOfChannels: 2,
        length,
        sampleRate: RATE,
        duration: length / RATE,
        getChannelData: (channel: number) => data[channel],
      };
    },
  } as unknown as BaseAudioContext;
}

describe('decodeAudioFile when the platform decoder comes back short', () => {
  it('re-reads a WAV with the built-in reader and says so', async () => {
    const wav = encodeWav(createPcm(2, RATE * 12, RATE), 16);
    const decoded = await decodeAudioFile(wav, truncatingContext(5));

    expect(decoded.via).toBe('wav-fallback');
    expect(duration(decoded.pcm)).toBe(12);
    expect(decoded.shortfall).toEqual({ decodedSeconds: 5, expectedSeconds: 12 });
  });

  it('keeps a short MP3 decode but reports what is missing', async () => {
    const mp3 = concat(...Array.from({ length: 400 }, () => mp3Frame(1)));
    const decoded = await decodeAudioFile(mp3.buffer as ArrayBuffer, truncatingContext(3));

    expect(decoded.via).toBe('platform');
    expect(duration(decoded.pcm)).toBe(3);
    expect(decoded.shortfall?.expectedSeconds).toBeCloseTo((400 * 1152) / RATE, 6);
  });

  it('reports nothing when the decode is whole', async () => {
    const wav = encodeWav(createPcm(2, RATE * 4, RATE), 16);
    const decoded = await decodeAudioFile(wav, truncatingContext(4));
    expect(decoded.via).toBe('platform');
    expect(decoded.shortfall).toBeUndefined();
  });
});
