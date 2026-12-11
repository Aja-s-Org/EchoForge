import { afterEach, describe, expect, it } from 'vitest';
import {
  nonNegative,
  nonNegativeInteger,
  nonNegativeIntegerEnv,
  positive,
  positiveEnv,
  positiveInteger,
  positiveIntegerEnv,
} from './env-number.js';

const FALLBACK = 42;

describe('env-number', () => {
  describe.each([
    ['positive', positive],
    ['nonNegative', nonNegative],
    ['positiveInteger', positiveInteger],
    ['nonNegativeInteger', nonNegativeInteger],
  ])('%s', (_name, read) => {
    it.each([
      ['undefined', undefined],
      ['an empty string', ''],
      ['whitespace', '   '],
      ['a non-numeric value', 'abc'],
      ['a number with a unit', '10s'],
      ['NaN', 'NaN'],
      ['Infinity', 'Infinity'],
      ['a negative value', '-1'],
      ['a negative fraction', '-0.5'],
    ])('returns the fallback for %s', (_label, raw) => {
      expect(read(raw, FALLBACK)).toBe(FALLBACK);
    });

    it('reads a positive whole number', () => {
      expect(read('7', FALLBACK)).toBe(7);
    });

    it('reads a value with surrounding whitespace', () => {
      expect(read(' 7 ', FALLBACK)).toBe(7);
    });
  });

  it('positive rejects 0 and accepts a fraction', () => {
    expect(positive('0', FALLBACK)).toBe(FALLBACK);
    expect(positive('0.25', FALLBACK)).toBe(0.25);
  });

  it('nonNegative accepts 0 and a fraction', () => {
    expect(nonNegative('0', FALLBACK)).toBe(0);
    expect(nonNegative('0.25', FALLBACK)).toBe(0.25);
  });

  it('positiveInteger rejects 0 and a fraction', () => {
    expect(positiveInteger('0', FALLBACK)).toBe(FALLBACK);
    expect(positiveInteger('1.5', FALLBACK)).toBe(FALLBACK);
  });

  it('nonNegativeInteger accepts 0 and rejects a fraction', () => {
    expect(nonNegativeInteger('0', FALLBACK)).toBe(0);
    expect(nonNegativeInteger('1.5', FALLBACK)).toBe(FALLBACK);
  });

  it('returns a fallback of 0 unchanged', () => {
    expect(positive(undefined, 0)).toBe(0);
    expect(positive('-3', 0)).toBe(0);
  });

  describe('readers that take a variable name', () => {
    const NAME = 'ENV_NUMBER_SPEC_VALUE';

    afterEach(() => {
      delete process.env[NAME];
    });

    it('return the fallback when the variable is unset', () => {
      expect(positiveEnv(NAME, FALLBACK)).toBe(FALLBACK);
      expect(positiveIntegerEnv(NAME, FALLBACK)).toBe(FALLBACK);
      expect(nonNegativeIntegerEnv(NAME, FALLBACK)).toBe(FALLBACK);
    });

    it.each([
      ['', FALLBACK, FALLBACK, FALLBACK],
      ['abc', FALLBACK, FALLBACK, FALLBACK],
      ['-2', FALLBACK, FALLBACK, FALLBACK],
      ['0', FALLBACK, FALLBACK, 0],
      ['1.5', 1.5, FALLBACK, FALLBACK],
      ['9', 9, 9, 9],
    ])('read %j from process.env', (raw, asPositive, asPositiveInteger, asNonNegativeInteger) => {
      process.env[NAME] = raw;
      expect(positiveEnv(NAME, FALLBACK)).toBe(asPositive);
      expect(positiveIntegerEnv(NAME, FALLBACK)).toBe(asPositiveInteger);
      expect(nonNegativeIntegerEnv(NAME, FALLBACK)).toBe(asNonNegativeInteger);
    });
  });
});
