import { describe, expect, it, vi } from 'vitest';
import { JobStore, titleFromScript, type StoredJob } from './jobStore';
import { JOBS_KEY } from './storage';

const job = (id: string, extra: Partial<StoredJob> = {}): StoredJob => ({
  jobId: id.repeat(32),
  title: 'Hello',
  voice: 'voice.wav',
  script: 'Hello there',
  language: 'en',
  createdAt: '2026-12-01T10:00:00.000Z',
  ...extra,
});

describe('JobStore', () => {
  it('keeps jobs newest first in sessionStorage and notifies subscribers', () => {
    const store = new JobStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.add(job('a'));
    store.add(job('b'));

    expect(store.getSnapshot().map((entry) => entry.jobId[0])).toEqual(['b', 'a']);
    expect(JSON.parse(window.sessionStorage.getItem(JOBS_KEY) ?? '[]')).toHaveLength(2);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('survives a reload of the tab', () => {
    new JobStore().add(job('c'));
    expect(new JobStore().get('c'.repeat(32))).toMatchObject({ voice: 'voice.wav' });
  });

  it('drops corrupt entries and tolerates broken JSON', () => {
    window.sessionStorage.setItem(JOBS_KEY, JSON.stringify([job('d'), { jobId: 'nope' }, null]));
    expect(new JobStore().getSnapshot()).toHaveLength(1);

    window.sessionStorage.setItem(JOBS_KEY, '{not json');
    expect(new JobStore().getSnapshot()).toEqual([]);
  });

  it('removes a job', () => {
    const store = new JobStore();
    store.add(job('e'));
    store.remove('e'.repeat(32));
    expect(store.getSnapshot()).toEqual([]);
  });
});

describe('titleFromScript', () => {
  it('keeps short scripts and cuts long ones at a word', () => {
    expect(titleFromScript('  Hello\n world ')).toBe('Hello world');
    const title = titleFromScript('Chapter three. The harbour was quiet when Mara walked down to the water.');
    expect(title).toBe('Chapter three. The harbour was quiet when Mara walked down…');
    expect(title.length).toBeLessThanOrEqual(61);
  });
});
