/**
 * How long a file is, read from the file's own structure rather than from the
 * platform decoder.
 *
 * `decodeAudioData` gives no sign when it returns less than the whole file, so
 * a track can open shorter than it is with nothing to say so. Comparing what
 * came back with what the file itself describes catches that. For WAV the
 * header is exact; for MP3 every frame is counted, so a wrong Xing/Info
 * header cannot mislead it the way it can mislead a decoder; for MP4/M4A the
 * movie header's duration is used.
 *
 * Returns null whenever the length cannot be read with confidence: no check
 * is better than a false alarm.
 */
import { isWav, readWavHeader } from './wav';

export interface MediaLength {
  format: 'wav' | 'mp3' | 'mp4';
  seconds: number;
}

export function mediaLength(bytes: Uint8Array): MediaLength | null {
  try {
    if (isWav(bytes)) return wavLength(bytes);
    if (ascii(bytes, 4, 4) === 'ftyp') return mp4Length(bytes);
    if (isOtherContainer(bytes)) return null;
    return mp3Length(bytes);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------- WAV

function wavLength(bytes: Uint8Array): MediaLength | null {
  const header = readWavHeader(bytes);
  const blockAlign = (header.bitDepth / 8) * header.channels;
  if (!(blockAlign > 0)) return null;
  const frames = Math.floor(header.dataLength / blockAlign);
  return { format: 'wav', seconds: frames / header.sampleRate };
}

// ---------------------------------------------------------------------- MP4

function mp4Length(bytes: Uint8Array): MediaLength | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = findBox(view, 0, bytes.length, 'moov');
  if (!moov) return null;
  const mvhd = findBox(view, moov.body, moov.end, 'mvhd');
  if (!mvhd) return null;

  const version = view.getUint8(mvhd.body);
  let timescale: number;
  let duration: number;
  if (version === 1) {
    timescale = view.getUint32(mvhd.body + 20);
    duration = Number(view.getBigUint64(mvhd.body + 24));
  } else {
    timescale = view.getUint32(mvhd.body + 12);
    duration = view.getUint32(mvhd.body + 16);
  }
  if (!timescale || !duration) return null;
  return { format: 'mp4', seconds: duration / timescale };
}

interface Box {
  body: number;
  end: number;
}

function findBox(view: DataView, start: number, end: number, type: string): Box | null {
  let cursor = start;
  while (cursor + 8 <= end) {
    let size = view.getUint32(cursor);
    let header = 8;
    if (size === 1) {
      if (cursor + 16 > end) return null;
      size = Number(view.getBigUint64(cursor + 8));
      header = 16;
    } else if (size === 0) {
      size = end - cursor;
    }
    if (size < header) return null;
    const name = String.fromCharCode(
      view.getUint8(cursor + 4),
      view.getUint8(cursor + 5),
      view.getUint8(cursor + 6),
      view.getUint8(cursor + 7),
    );
    const boxEnd = Math.min(end, cursor + size);
    if (name === type) return { body: cursor + header, end: boxEnd };
    cursor += size;
  }
  return null;
}

// ---------------------------------------------------------------------- MP3

/** kbps, indexed [MPEG-1 ? 0 : 1][layer 1..3][bitrate index]. */
const BITRATES: readonly (readonly (readonly number[])[])[] = [
  [
    [],
    [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
    [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  ],
  [
    [],
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  ],
];

/** Hz, indexed by the header's version bits (0 = 2.5, 2 = 2, 3 = 1). */
const SAMPLE_RATES: Record<number, readonly number[]> = {
  0: [11025, 12000, 8000],
  2: [22050, 24000, 16000],
  3: [44100, 48000, 32000],
};

/** How far past the ID3 tag the first frame may start; encoders sometimes pad. */
const FIRST_FRAME_WINDOW = 4096;

interface FrameHeader {
  version: number;
  layer: number;
  sampleRate: number;
  length: number;
  samples: number;
}

export function mp3Length(bytes: Uint8Array): MediaLength | null {
  const start = skipId3v2(bytes);
  const first = findFrame(bytes, start, Math.min(bytes.length, start + FIRST_FRAME_WINDOW), null);
  if (!first) return null;

  const reference = first.header;
  let position = first.at;
  let samples = 0;
  let frames = 0;

  while (position + 4 <= bytes.length) {
    const header = parseFrameHeader(bytes, position);
    if (header && sameStream(header, reference) && position + header.length <= bytes.length) {
      samples += header.samples;
      frames++;
      position += header.length;
      continue;
    }
    if (isTrailingTag(bytes, position)) break;
    // Lost sync: corrupt data or junk between frames. Resynchronise on the
    // next header that a second header confirms.
    const next = findFrame(bytes, position + 1, bytes.length, reference);
    if (!next) break;
    position = next.at;
  }

  if (frames < 2) return null;
  return { format: 'mp3', seconds: samples / reference.sampleRate };
}

function parseFrameHeader(bytes: Uint8Array, at: number): FrameHeader | null {
  if (at + 4 > bytes.length) return null;
  const b1 = bytes[at + 1];
  const b2 = bytes[at + 2];
  if (bytes[at] !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const version = (b1 >> 3) & 3;
  const layerBits = (b1 >> 1) & 3;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (version === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) {
    return null;
  }

  const layer = 4 - layerBits;
  const mpeg1 = version === 3;
  const bitrate = BITRATES[mpeg1 ? 0 : 1][layer][bitrateIndex] * 1000;
  const sampleRate = SAMPLE_RATES[version][rateIndex];
  const padding = (b2 >> 1) & 1;

  let length: number;
  let samples: number;
  if (layer === 1) {
    length = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
    samples = 384;
  } else if (layer === 2 || mpeg1) {
    length = Math.floor((144 * bitrate) / sampleRate) + padding;
    samples = 1152;
  } else {
    length = Math.floor((72 * bitrate) / sampleRate) + padding;
    samples = 576;
  }
  return { version, layer, sampleRate, length, samples };
}

function sameStream(a: FrameHeader, b: FrameHeader): boolean {
  return a.version === b.version && a.layer === b.layer && a.sampleRate === b.sampleRate;
}

/**
 * The first offset in [from, to) holding a frame header that is followed by
 * another header of the same stream, or by the exact end of the file. A lone
 * 0xFFE sync pattern turns up by chance in compressed data; two in a row at
 * the right distance practically never does.
 */
function findFrame(
  bytes: Uint8Array,
  from: number,
  to: number,
  reference: FrameHeader | null,
): { at: number; header: FrameHeader } | null {
  for (let at = from; at + 4 <= to; at++) {
    if (bytes[at] !== 0xff) continue;
    const header = parseFrameHeader(bytes, at);
    if (!header || (reference && !sameStream(header, reference))) continue;
    const next = at + header.length;
    if (next === bytes.length) return { at, header };
    const following = parseFrameHeader(bytes, next);
    if (following && sameStream(following, header)) return { at, header };
  }
  return null;
}

function skipId3v2(bytes: Uint8Array): number {
  let offset = 0;
  while (offset + 10 <= bytes.length && ascii(bytes, offset, 3) === 'ID3') {
    const flags = bytes[offset + 5];
    const size =
      ((bytes[offset + 6] & 0x7f) << 21) |
      ((bytes[offset + 7] & 0x7f) << 14) |
      ((bytes[offset + 8] & 0x7f) << 7) |
      (bytes[offset + 9] & 0x7f);
    offset += 10 + size + (flags & 0x10 ? 10 : 0);
  }
  return offset;
}

function isTrailingTag(bytes: Uint8Array, at: number): boolean {
  return (
    ascii(bytes, at, 3) === 'TAG' ||
    ascii(bytes, at, 8) === 'APETAGEX' ||
    ascii(bytes, at, 6) === 'LYRICS'
  );
}

/** Formats whose bytes could contain a chance MP3 sync pattern. */
function isOtherContainer(bytes: Uint8Array): boolean {
  const magic = ascii(bytes, 0, 4);
  return magic === 'OggS' || magic === 'fLaC' || magic === 'FORM' || magic === 'RIFF' || magic === 'caff';
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.length) return '';
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}
