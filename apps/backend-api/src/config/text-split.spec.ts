import { describe, expect, it } from 'vitest';
import { splitText } from './text-split.js';

describe('splitText (#52)', () => {
  it('returns the normalised text when it is not split', () => {
    expect(splitText('  Hello\n there.  ', 1)).toEqual(['Hello there.']);
    expect(splitText('   ', 3)).toEqual([]);
  });

  it('splits at sentence ends into parts of similar length', () => {
    expect(splitText('One. Two. Three. Four.', 2)).toEqual(['One. Two.', 'Three. Four.']);
    expect(splitText('Is it? Yes! It is; fine: done.', 3)).toHaveLength(3);
  });

  it('keeps every word, in order, and never makes more parts than asked', () => {
    const text = Array.from({ length: 120 }, (_, i) => `Sentence number ${i} is here.`).join('  ');
    for (const parts of [2, 3, 4]) {
      const result = splitText(text, parts);
      expect(result).toHaveLength(parts);
      expect(result.join(' ')).toBe(text.replace(/\s+/g, ' '));
      const lengths = result.map((part) => part.length);
      expect(Math.max(...lengths) / Math.min(...lengths)).toBeLessThan(1.2);
    }
  });

  it('splits one long sentence at words', () => {
    const text = Array.from({ length: 200 }, (_, i) => `word${i}`).join(' ');
    const result = splitText(text, 4);
    expect(result).toHaveLength(4);
    expect(result.join(' ')).toBe(text);
  });

  it('splits CJK text at its own punctuation and, without any, by length', () => {
    expect(splitText('你好。世界很大。我们走吧。再见。', 2)).toEqual(['你好。世界很大。', '我们走吧。再见。']);
    const run = '字'.repeat(200);
    const result = splitText(run, 4);
    expect(result).toHaveLength(4);
    expect(result.join('')).toBe(run);
  });

  it('gives fewer parts than asked for a text with fewer pieces', () => {
    expect(splitText('Hi.', 3)).toEqual(['Hi.']);
  });
});
