import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { estimateSnrDb, NOISY_BELOW_DB } from './sampleNoise';

/**
 * Calibration of the sample noise threshold (#189), skipped unless
 * SAMPLE_NOISE_CALIBRATION_DIR names a directory of 16-bit mono WAVs named
 * `<speaker>_<condition>.wav`, as `sample_cleanup_eval.py prepare` writes to
 * W/samples. Runs the browser's own measurement on each and prints the range
 * per condition. See docs/performance/sample-cleanup.md.
 */
const dir = process.env['SAMPLE_NOISE_CALIBRATION_DIR'];

/** The samples of a 16-bit PCM WAV as floats, and its rate. */
function readPcm16Wav(bytes: Uint8Array): { samples: Float32Array; rate: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let rate = 0;
  let channels = 1;
  while (offset + 8 <= view.byteLength) {
    const id = String.fromCharCode(...bytes.subarray(offset, offset + 4));
    const size = view.getUint32(offset + 4, true);
    if (id === 'fmt ') {
      channels = view.getUint16(offset + 10, true);
      rate = view.getUint32(offset + 12, true);
      if (view.getUint16(offset + 22, true) !== 16) throw new Error('not 16-bit');
    } else if (id === 'data') {
      const count = Math.floor(Math.min(size, view.byteLength - offset - 8) / 2 / channels);
      const samples = new Float32Array(count);
      for (let i = 0; i < count; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) sum += view.getInt16(offset + 8 + (i * channels + c) * 2, true);
        samples[i] = sum / channels / 32768;
      }
      return { samples, rate };
    }
    offset += 8 + size + (size % 2);
  }
  throw new Error('no data chunk');
}

describe.skipIf(!dir)('sample noise calibration (#189)', () => {
  it('measures every sample', () => {
    const rows: { file: string; condition: string; snrDb: number | undefined }[] = [];
    let milliseconds = 0;
    for (const file of readdirSync(dir as string).filter((name) => name.endsWith('.wav')).sort()) {
      const { samples, rate } = readPcm16Wav(readFileSync(join(dir as string, file)));
      const condition = file.replace(/^[^_]+_/, '').replace(/\.wav$/, '');
      const start = performance.now();
      const snrDb = estimateSnrDb(samples, rate);
      milliseconds += performance.now() - start;
      rows.push({ file, condition, snrDb });
    }
    console.log(`mean measurement time: ${(milliseconds / rows.length).toFixed(1)} ms per sample`);
    const byCondition = new Map<string, number[]>();
    for (const row of rows) {
      const list = byCondition.get(row.condition) ?? [];
      list.push(row.snrDb ?? Number.NaN);
      byCondition.set(row.condition, list);
    }
    const lines = [`threshold: noisy below ${NOISY_BELOW_DB} dB`];
    for (const [condition, values] of byCondition) {
      const sorted = [...values].sort((a, b) => a - b);
      const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
      const flagged = sorted.filter((v) => v < NOISY_BELOW_DB).length;
      lines.push(
        `${condition}\tn=${sorted.length}\tmin=${sorted[0]?.toFixed(1)}\tmean=${mean.toFixed(1)}\tmax=${sorted.at(-1)?.toFixed(1)}\tflagged=${flagged}`,
      );
    }
    console.log(lines.join('\n'));
    const out = process.env['SAMPLE_NOISE_CALIBRATION_OUT'];
    if (out) writeFileSync(out, JSON.stringify(rows, null, 1));
    expect(rows.length).toBeGreaterThan(0);
  });
});
