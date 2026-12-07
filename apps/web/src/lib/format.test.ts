import { describe, expect, it } from 'vitest';
import { capitalise } from './format';

describe('capitalise (#141)', () => {
  it('upper-cases only the first letter', () => {
    expect(capitalise('aja')).toBe('Aja');
    expect(capitalise('ada lovelace')).toBe('Ada lovelace');
    expect(capitalise('mcDonald')).toBe('McDonald');
  });

  it('leaves capitals, digits, symbols and empty text alone', () => {
    expect(capitalise('Aja')).toBe('Aja');
    expect(capitalise('ÉMILE')).toBe('ÉMILE');
    expect(capitalise('7of9')).toBe('7of9');
    expect(capitalise('')).toBe('');
  });

  it('handles accented and astral first characters', () => {
    expect(capitalise('émile')).toBe('Émile');
    expect(capitalise('😀 smile')).toBe('😀 smile');
    expect(capitalise('𐐨ost')).toBe('𐐀ost');
  });
});
