import { describe, expect, it } from 'vitest';
import { mp3Duration, parseFrameHeader } from './mp3';

// Synthetic MPEG audio built byte by byte, so no audio fixtures are needed.

interface FrameSpec {
  /** 1, 2 or 2.5. */
  version?: 1 | 2 | 2.5;
  layer?: 1 | 2 | 3;
  bitrateIndex?: number;
  rateIndex?: number;
  padding?: boolean;
  mono?: boolean;
}

const VERSION_BITS = { 1: 3, 2: 2, 2.5: 0 } as const;

/** A deterministic byte stream: payload bytes that are not all zero. */
function noise(length: number, seed: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let state = seed >>> 0 || 1;
  for (let i = 0; i < length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[i] = state & 0xff;
  }
  return bytes;
}

function frame(
  spec: FrameSpec = {},
  fill?: (body: Uint8Array) => void
): Uint8Array {
  const {
    version = 1,
    layer = 3,
    bitrateIndex = 9,
    rateIndex = 0,
    padding = false,
    mono = false,
  } = spec;
  const header = new Uint8Array([
    0xff,
    0xe0 | (VERSION_BITS[version] << 3) | ((4 - layer) << 1) | 1,
    (bitrateIndex << 4) | (rateIndex << 2) | (padding ? 2 : 0),
    mono ? 0xc0 : 0x00,
  ]);
  const parsed = parseFrameHeader(header, 0);
  if (!parsed) throw new Error('bad test frame');
  const bytes = noise(parsed.frameBytes, parsed.frameBytes * 7 + bitrateIndex);
  bytes.set(header, 0);
  fill?.(bytes);
  return bytes;
}

/** `count` frames, padded the way a CBR encoder pads to keep the average bit rate. */
function frames(
  count: number,
  spec: FrameSpec = {},
  bitrates?: number[]
): Uint8Array[] {
  return Array.from({ length: count }, (_, i) =>
    frame({
      ...spec,
      bitrateIndex: bitrates
        ? bitrates[i % bitrates.length]
        : spec.bitrateIndex,
      padding: i % 3 === 1,
    })
  );
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

function setUint32(bytes: Uint8Array, offset: number, value: number) {
  new DataView(bytes.buffer, bytes.byteOffset).setUint32(offset, value);
}

function mp3(parts: Uint8Array[]): File {
  return new File(parts as BlobPart[], 'talk.mp3', { type: 'audio/mpeg' });
}

function id3v2(size: number): Uint8Array {
  // Tag body full of what looks like frame syncs, which must be skipped, not counted.
  const tag = new Uint8Array(10 + size).fill(0xff);
  tag.set(ascii('ID3\x04\x00\x00'), 0);
  tag.set(
    [(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f],
    6
  );
  return tag;
}

function expectClose(actual: number | undefined, expected: number) {
  expect(actual).toBeDefined();
  // Within 0.1%, well inside the worker's 5% + 1 s.
  expect(Math.abs((actual as number) - expected) / expected).toBeLessThan(
    0.001
  );
}

describe('parseFrameHeader', () => {
  it('reads the bit rate, rate, samples and size of each version and layer', () => {
    expect(parseFrameHeader(frame(), 0)).toMatchObject({
      version: 1,
      layer: 3,
      bitrate: 128000,
      sampleRate: 44100,
      samplesPerFrame: 1152,
      frameBytes: 417,
    });
    expect(parseFrameHeader(frame({ padding: true }), 0)?.frameBytes).toBe(418);
    expect(
      parseFrameHeader(frame({ version: 2, bitrateIndex: 8 }), 0)
    ).toMatchObject({
      sampleRate: 22050,
      bitrate: 64000,
      samplesPerFrame: 576,
      frameBytes: 208,
    });
    expect(
      parseFrameHeader(
        frame({ version: 2.5, bitrateIndex: 4, rateIndex: 2 }),
        0
      )
    ).toMatchObject({
      sampleRate: 8000,
      bitrate: 32000,
      samplesPerFrame: 576,
      frameBytes: 288,
    });
    expect(
      parseFrameHeader(frame({ layer: 2, bitrateIndex: 10 }), 0)
    ).toMatchObject({
      samplesPerFrame: 1152,
      frameBytes: 626,
    });
    expect(
      parseFrameHeader(frame({ layer: 1, bitrateIndex: 12 }), 0)
    ).toMatchObject({
      samplesPerFrame: 384,
      frameBytes: 416,
    });
  });

  it('refuses free-format, bad and reserved fields', () => {
    expect(
      parseFrameHeader(new Uint8Array([0xff, 0xfb, 0x00, 0x00]), 0)
    ).toBeUndefined();
    expect(
      parseFrameHeader(new Uint8Array([0xff, 0xfb, 0xf0, 0x00]), 0)
    ).toBeUndefined();
    expect(
      parseFrameHeader(new Uint8Array([0xff, 0xfb, 0x9c, 0x00]), 0)
    ).toBeUndefined();
    expect(
      parseFrameHeader(new Uint8Array([0xff, 0xeb, 0x90, 0x00]), 0)
    ).toBeUndefined();
    expect(
      parseFrameHeader(new Uint8Array([0xff, 0xf9, 0x90, 0x00]), 0)
    ).toBeUndefined();
    expect(
      parseFrameHeader(new Uint8Array([0xff, 0xfb, 0x90]), 0)
    ).toBeUndefined();
  });
});

describe('mp3Duration', () => {
  it('sums the frames of a CBR file with no Xing header', async () => {
    expectClose(await mp3Duration(mp3(frames(3000))), (3000 * 1152) / 44100);
  });

  it('uses the frame count in a Xing header for a VBR file', async () => {
    const xing = frame({ bitrateIndex: 9 }, (body) => {
      body.fill(0, 4);
      body.set(ascii('Xing'), 4 + 32);
      setUint32(body, 4 + 32 + 4, 0x0f);
      setUint32(body, 4 + 32 + 8, 5000);
    });
    // Only a few audio frames are present: the count must come from the header.
    const file = mp3([xing, ...frames(50, {}, [5, 9, 11, 14])]);
    expectClose(await mp3Duration(file), (5000 * 1152) / 44100);
  });

  it('leaves out the encoder delay and padding a LAME tag records', async () => {
    const xing = frame({ bitrateIndex: 9 }, (body) => {
      body.fill(0, 4);
      const at = 4 + 32;
      body.set(ascii('Xing'), at);
      setUint32(body, at + 4, 0x0f);
      setUint32(body, at + 8, 5000);
      // Frames, bytes, a 100-byte table of contents and quality come first.
      const lame = at + 8 + 4 + 4 + 100 + 4;
      body.set(ascii('LAME3.100'), lame);
      // 576 samples of delay and 1000 of padding, 12 bits each.
      body.set(
        [576 >> 4, ((576 & 0x0f) << 4) | (1000 >> 8), 1000 & 0xff],
        lame + 21
      );
    });
    const duration = await mp3Duration(mp3([xing, ...frames(20)]));
    expect(duration).toBeCloseTo((5000 * 1152 - 1576) / 44100, 9);
  });

  it('finds an Info header in a mono MPEG-1 file at the shorter side-info offset', async () => {
    const info = frame({ mono: true }, (body) => {
      body.fill(0, 4);
      body.set(ascii('Info'), 4 + 17);
      setUint32(body, 4 + 17 + 4, 0x01);
      setUint32(body, 4 + 17 + 8, 1234);
    });
    expectClose(
      await mp3Duration(mp3([info, ...frames(10, { mono: true })])),
      (1234 * 1152) / 44100
    );
  });

  it('skips a Xing frame without a frame count and walks the rest', async () => {
    const xing = frame({}, (body) => {
      body.fill(0, 4);
      body.set(ascii('Xing'), 4 + 32);
      setUint32(body, 4 + 32 + 4, 0x00);
    });
    expectClose(
      await mp3Duration(mp3([xing, ...frames(400, {}, [5, 9, 14])])),
      (400 * 1152) / 44100
    );
  });

  it('uses the frame count in a VBRI header', async () => {
    const vbri = frame({}, (body) => {
      body.fill(0, 4);
      body.set(ascii('VBRI'), 36);
      setUint32(body, 50, 7777);
    });
    expectClose(
      await mp3Duration(mp3([vbri, ...frames(20)])),
      (7777 * 1152) / 44100
    );
  });

  it('skips an ID3v2 tag in front and ID3v1 and APEv2 tags at the end', async () => {
    const ape = new Uint8Array(32 + 64 + 32);
    ape.set(ascii('APETAGEX'), 0);
    ape.set(ascii('APETAGEX'), 96);
    new DataView(ape.buffer).setUint32(96 + 12, 64 + 32, true);
    ape[96 + 23] = 0x80;
    const id3v1 = new Uint8Array(128).fill(0xff);
    id3v1.set(ascii('TAG'), 0);
    // A tag far bigger than the first-frame search window.
    const file = mp3([id3v2(400_000), ...frames(1000), ape, id3v1]);
    expectClose(await mp3Duration(file), (1000 * 1152) / 44100);
  });

  it('reads MPEG-2 Layer III at 22.05 kHz', async () => {
    expectClose(
      await mp3Duration(mp3(frames(2000, { version: 2, bitrateIndex: 8 }))),
      (2000 * 576) / 22050
    );
  });

  it('reads MPEG-2.5 and Layer II', async () => {
    expectClose(
      await mp3Duration(
        mp3(frames(300, { version: 2.5, bitrateIndex: 4, rateIndex: 2 }))
      ),
      (300 * 576) / 8000
    );
    expectClose(
      await mp3Duration(mp3(frames(300, { layer: 2, bitrateIndex: 10 }))),
      (300 * 1152) / 44100
    );
  });

  it('resyncs past garbage and ignores a truncated last frame', async () => {
    const tail = frame().subarray(0, 200);
    const file = mp3([
      noise(5000, 1),
      ...frames(500),
      noise(3000, 2),
      ...frames(500),
      tail,
    ]);
    expectClose(await mp3Duration(file), (1000 * 1152) / 44100);
  });

  it('is undefined for something that is not MPEG audio', async () => {
    expect(await mp3Duration(mp3([noise(200_000, 3)]))).toBeUndefined();
    expect(await mp3Duration(mp3([ascii('ID3')]))).toBeUndefined();
    expect(await mp3Duration(mp3([]))).toBeUndefined();
  });

  it('reads a file larger than one read slice, frame by frame', async () => {
    // About 3.5 MB of 128 kbit/s audio, spanning several 1 MB reads.
    const count = 8400;
    expectClose(await mp3Duration(mp3(frames(count))), (count * 1152) / 44100);
  });
});
