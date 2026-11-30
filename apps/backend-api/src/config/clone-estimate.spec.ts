import { describe, expect, it } from 'vitest';
import {
  CLONE_DEADLINE_SAFETY,
  DEFAULT_CLONE_SECONDS_PER_CHAR,
  DEFAULT_CLONE_STARTUP_SECONDS,
  estimateCloneSeconds,
  getCloneTimeModel,
  maxCloneChars,
} from './clone-estimate';

const model = { startupSeconds: 100, secondsPerChar: 2, transcribeSeconds: 40, deadlineSeconds: 10_000 };

describe('clone time model', () => {
  it('uses the measured defaults without env and has no deadline locally', () => {
    expect(getCloneTimeModel({})).toEqual({
      startupSeconds: DEFAULT_CLONE_STARTUP_SECONDS,
      secondsPerChar: DEFAULT_CLONE_SECONDS_PER_CHAR,
      transcribeSeconds: 40,
    });
  });

  it('reads Terraform env and ignores invalid values', () => {
    expect(
      getCloneTimeModel({
        VOICE_CLONE_STARTUP_SECONDS: '90',
        VOICE_CLONE_SECONDS_PER_CHAR: '1.5',
        VOICE_CLONE_TRANSCRIBE_SECONDS: 'nope',
        VOICE_JOB_DEADLINE_SECONDS: '10500',
      }),
    ).toEqual({
      startupSeconds: 90,
      secondsPerChar: 1.5,
      transcribeSeconds: 40,
      deadlineSeconds: 10500,
    });
    expect(getCloneTimeModel({ VOICE_JOB_DEADLINE_SECONDS: '0' }).deadlineSeconds).toBeUndefined();
  });

  it('estimates from the text length, adding Whisper only without a transcript', () => {
    expect(estimateCloneSeconds(250, true, model)).toBe(600);
    expect(estimateCloneSeconds(250, false, model)).toBe(640);
  });

  it('limits text to what fits in the deadline with a safety margin', () => {
    const limit = (10_000 * CLONE_DEADLINE_SAFETY - 100) / 2;
    expect(maxCloneChars(true, model)).toBe(Math.floor(limit));
    expect(maxCloneChars(false, model)).toBe(Math.floor(limit - 20));
    expect(maxCloneChars(true, { ...model, deadlineSeconds: undefined })).toBeUndefined();
  });
});
