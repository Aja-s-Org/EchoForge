/**
 * An MP3's length from its frame headers, without decoding any audio (#162).
 *
 * Decoding an hour of MP3 in the browser takes gigabytes of memory (Chromium
 * decodes at the file's own rate and channel count before resampling), so the
 * Enhance page reads the length from the bytes instead: a Xing/Info or VBRI
 * header's frame count when there is one, otherwise the sum of every frame.
 * The file is read in slices, so memory stays small whatever its size.
 */

/** Bytes read from the file at a time. */
const CHUNK_BYTES = 1024 * 1024;
/** How far past the tags to look for the first frame before giving up. */
const FIRST_FRAME_SEARCH_BYTES = 256 * 1024;

export interface FrameHeader {
  /** 1 for MPEG-1, 2 for MPEG-2, 2.5 for MPEG-2.5. */
  version: 1 | 2 | 2.5;
  layer: 1 | 2 | 3;
  sampleRate: number;
  /** Bits per second. */
  bitrate: number;
  samplesPerFrame: number;
  /** The whole frame, header included, in bytes. */
  frameBytes: number;
  mono: boolean;
}

// Kbit/s by bitrate index; index 0 (free format) and 15 (bad) are refused.
const BITRATES: Record<string, readonly number[]> = {
  '1-1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1-2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1-3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2-1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2-2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2-3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};

const SAMPLE_RATES: Record<number, readonly number[]> = {
  1: [44100, 48000, 32000],
  2: [22050, 24000, 16000],
  2.5: [11025, 12000, 8000],
};

/** Parses the four-byte MPEG audio frame header at `offset`, or undefined if there isn't one. */
export function parseFrameHeader(
  bytes: Uint8Array,
  offset: number
): FrameHeader | undefined {
  if (offset + 4 > bytes.length) return undefined;
  const b1 = byteAt(bytes, offset + 1);
  const b2 = byteAt(bytes, offset + 2);
  if (byteAt(bytes, offset) !== 0xff || (b1 & 0xe0) !== 0xe0) return undefined;
  const versionBits = (b1 >> 3) & 3;
  const layerBits = (b1 >> 1) & 3;
  if (versionBits === 1 || layerBits === 0) return undefined;
  const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
  const layer = (4 - layerBits) as 1 | 2 | 3;
  const bitrateIndex = b2 >> 4;
  const rateIndex = (b2 >> 2) & 3;
  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3)
    return undefined;
  const bitrate =
    (BITRATES[`${version === 1 ? 1 : 2}-${layer}`]?.[bitrateIndex] ?? 0) * 1000;
  const sampleRate = SAMPLE_RATES[version]?.[rateIndex] ?? 0;
  if (!bitrate || !sampleRate) return undefined;
  const padding = (b2 >> 1) & 1;
  const samplesPerFrame =
    layer === 1 ? 384 : layer === 2 || version === 1 ? 1152 : 576;
  const frameBytes =
    layer === 1
      ? (Math.floor((12 * bitrate) / sampleRate) + padding) * 4
      : Math.floor(((samplesPerFrame / 8) * bitrate) / sampleRate) + padding;
  return {
    version,
    layer,
    sampleRate,
    bitrate,
    samplesPerFrame,
    frameBytes,
    mono: byteAt(bytes, offset + 3) >> 6 === 3,
  };
}

/** A byte, or 0 past the end. */
function byteAt(bytes: Uint8Array, offset: number): number {
  return bytes[offset] ?? 0;
}

function sameStream(a: FrameHeader, b: FrameHeader): boolean {
  return (
    a.version === b.version &&
    a.layer === b.layer &&
    a.sampleRate === b.sampleRate
  );
}

function uint32(bytes: Uint8Array, offset: number): number {
  return (
    ((byteAt(bytes, offset) << 24) |
      (byteAt(bytes, offset + 1) << 16) |
      (byteAt(bytes, offset + 2) << 8) |
      byteAt(bytes, offset + 3)) >>>
    0
  );
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  if (offset + length > bytes.length) return '';
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/**
 * What a first frame's Xing/Info or VBRI header says: whether it is one (so
 * it holds no audio), the number of audio frames if it gives one, and the
 * samples an encoder added at the start and end if a LAME tag records them.
 */
export function vbrHeader(
  bytes: Uint8Array,
  offset: number,
  header: FrameHeader
): { present: boolean; frames?: number; trimSamples?: number } {
  if (header.layer === 3) {
    const sideInfo =
      header.version === 1 ? (header.mono ? 17 : 32) : header.mono ? 9 : 17;
    // A CRC, which encoders don't write on this frame, would push it two bytes on.
    for (const at of [offset + 4 + sideInfo, offset + 6 + sideInfo]) {
      const tag = ascii(bytes, at, 4);
      if (tag !== 'Xing' && tag !== 'Info') continue;
      if (at + 12 > bytes.length) return { present: true };
      const flags = uint32(bytes, at + 4);
      const frames = flags & 1 ? uint32(bytes, at + 8) : undefined;
      // The LAME tag follows the fields the flags say are present.
      const lame =
        at +
        8 +
        (flags & 1 ? 4 : 0) +
        (flags & 2 ? 4 : 0) +
        (flags & 4 ? 100 : 0) +
        (flags & 8 ? 4 : 0);
      const encoder = ascii(bytes, lame, 4);
      let trimSamples: number | undefined;
      if (
        (encoder === 'LAME' || encoder === 'Lavc' || encoder === 'Lavf') &&
        lame + 24 <= bytes.length
      ) {
        // 12 bits of encoder delay, then 12 of end padding, 21 bytes in.
        const delay =
          (byteAt(bytes, lame + 21) << 4) | (byteAt(bytes, lame + 22) >> 4);
        const padding =
          ((byteAt(bytes, lame + 22) & 0x0f) << 8) | byteAt(bytes, lame + 23);
        trimSamples = delay + padding;
      }
      return { present: true, frames: frames || undefined, trimSamples };
    }
  }
  if (ascii(bytes, offset + 36, 4) === 'VBRI' && offset + 54 <= bytes.length) {
    return { present: true, frames: uint32(bytes, offset + 50) || undefined };
  }
  return { present: false };
}

async function readBytes(
  blob: Blob,
  start: number,
  end: number
): Promise<Uint8Array> {
  const slice = blob.slice(start, end);
  if (typeof slice.arrayBuffer === 'function')
    return new Uint8Array(await slice.arrayBuffer());
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(slice);
  });
}

/** Where the audio lies once ID3v2 tags at the start and ID3v1/APEv2 tags at the end are left out. */
async function audioRange(blob: Blob): Promise<{ start: number; end: number }> {
  let start = 0;
  // Some files carry more than one ID3v2 tag in a row.
  for (;;) {
    const head = await readBytes(blob, start, start + 10);
    if (head.length < 10 || ascii(head, 0, 3) !== 'ID3') break;
    // The size is four syncsafe (7-bit) bytes and leaves out the 10-byte header.
    const size =
      ((byteAt(head, 6) & 0x7f) << 21) |
      ((byteAt(head, 7) & 0x7f) << 14) |
      ((byteAt(head, 8) & 0x7f) << 7) |
      (byteAt(head, 9) & 0x7f);
    const footer = byteAt(head, 5) & 0x10 ? 10 : 0;
    start += 10 + size + footer;
  }

  let end = blob.size;
  if (end - start >= 128) {
    const tail = await readBytes(blob, end - 128, end);
    if (ascii(tail, 0, 3) === 'TAG') end -= 128;
  }
  if (end - start >= 32) {
    const footer = await readBytes(blob, end - 32, end);
    if (ascii(footer, 0, 8) === 'APETAGEX') {
      // Little-endian size: items plus footer; the flags say whether a 32-byte header leads it.
      const size =
        (byteAt(footer, 12) |
          (byteAt(footer, 13) << 8) |
          (byteAt(footer, 14) << 16) |
          (byteAt(footer, 15) << 24)) >>>
        0;
      const hasHeader = (byteAt(footer, 23) & 0x80) !== 0;
      end = Math.max(start, end - size - (hasHeader ? 32 : 0));
    }
  }
  return { start, end: Math.max(start, end) };
}

/**
 * An MP3's length in seconds from its frame headers, or undefined if no run
 * of MPEG audio frames could be found. Never decodes any audio.
 */
export async function mp3Duration(blob: Blob): Promise<number | undefined> {
  const { start, end } = await audioRange(blob);
  if (end - start < 4) return undefined;

  // A sliding window over the file, refilled from `at` when a read runs past it.
  let windowStart = start;
  let window: Uint8Array = new Uint8Array(0);
  const ensure = async (at: number, length: number) => {
    if (at >= windowStart && at + length <= windowStart + window.length) return;
    windowStart = at;
    window = await readBytes(
      blob,
      at,
      Math.min(end, at + Math.max(CHUNK_BYTES, length))
    );
  };
  const headerAt = async (at: number): Promise<FrameHeader | undefined> => {
    if (at + 4 > end) return undefined;
    await ensure(at, 4);
    return parseFrameHeader(window, at - windowStart);
  };
  // A header is only trusted when the frame after it (or the end of the audio) follows.
  const confirmed = async (
    at: number,
    first?: FrameHeader
  ): Promise<FrameHeader | undefined> => {
    const header = await headerAt(at);
    if (!header || (first && !sameStream(first, header))) return undefined;
    const next = at + header.frameBytes;
    if (next > end) return undefined;
    if (next + 4 > end) return header;
    const following = await headerAt(next);
    return following && sameStream(header, following) ? header : undefined;
  };

  // The next offset from `at` (before `limit`) that starts with a frame sync, scanned without awaiting per byte.
  const nextSync = async (at: number, limit: number): Promise<number> => {
    while (at + 4 <= limit) {
      await ensure(at, 4);
      const stop = Math.min(window.length - 1, limit - windowStart - 3);
      for (let i = at - windowStart; i < stop; i++) {
        if (window[i] === 0xff && (byteAt(window, i + 1) & 0xe0) === 0xe0)
          return windowStart + i;
      }
      at = windowStart + Math.max(stop, at - windowStart + 1);
    }
    return limit;
  };
  // Steps on from `at` until a confirmed frame (of the first frame's stream, once known) turns up.
  const resync = async (at: number, limit: number, stream?: FrameHeader) => {
    for (
      at = await nextSync(at, limit);
      at + 4 <= limit;
      at = await nextSync(at + 1, limit)
    ) {
      const header = await confirmed(at, stream);
      if (header) return { at, header };
    }
    return undefined;
  };

  const found = await resync(
    start,
    Math.min(end, start + FIRST_FRAME_SEARCH_BYTES + 4)
  );
  if (!found) return undefined;
  const first = found.header;
  let position = found.at;

  await ensure(position, 256);
  const vbr = vbrHeader(window, position - windowStart, first);
  if (vbr.frames) {
    const samples = vbr.frames * first.samplesPerFrame;
    // Without the encoder's delay and padding: the length of what was encoded.
    const trim =
      vbr.trimSamples !== undefined && vbr.trimSamples < samples
        ? vbr.trimSamples
        : 0;
    return (samples - trim) / first.sampleRate;
  }
  // A VBR header frame without a count holds no audio, so it isn't counted.
  if (vbr.present) position += first.frameBytes;

  let frames = 0;
  let frameBytes = 0;
  while (position + 4 <= end) {
    const header = await headerAt(position);
    if (
      header &&
      sameStream(first, header) &&
      position + header.frameBytes <= end
    ) {
      frames += 1;
      frameBytes += header.frameBytes;
      position += header.frameBytes;
      continue;
    }
    // Lost sync: step on until a confirmed frame of the same stream turns up.
    const next = await resync(position + 1, end, first);
    if (!next) break;
    position = next.at;
  }
  // Mostly something other than audio frames: don't trust the count.
  if (frames === 0 || frameBytes < (end - start) / 2) return undefined;
  return (frames * first.samplesPerFrame) / first.sampleRate;
}
