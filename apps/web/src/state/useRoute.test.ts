import { describe, expect, it } from 'vitest';
import { jobHref, parseRoute } from './useRoute';

describe('parseRoute', () => {
  it('reads job pages and falls back to home', () => {
    const id = 'a'.repeat(32);
    expect(parseRoute(jobHref(id))).toEqual({ name: 'job', jobId: id });
    expect(parseRoute('#/jobs/not-an-id')).toEqual({ name: 'home' });
    expect(parseRoute('')).toEqual({ name: 'home' });
  });
});
