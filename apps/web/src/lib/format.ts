export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

/** 74 → "1:14". */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(whole / 60);
  return `${minutes}:${String(whole % 60).padStart(2, '0')}`;
}

/** A rough, friendly duration: "under a minute", "about 4 min", "about 1 h 20 min". */
export function formatApprox(seconds: number): string {
  if (seconds < 60) return 'under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `about ${hours} h` : `about ${hours} h ${rest} min`;
}

/** Minutes of audio to one decimal place: 90 → "1.5 min", 900 → "15 min". */
export function formatMinutes(seconds: number): string {
  return `${Number((Math.max(0, seconds) / 60).toFixed(1))} min`;
}

/** "in 5 h", "in 40 min", "in under a minute" until `iso`. */
export function formatUntil(iso: string, now = Date.now()): string {
  const seconds = (Date.parse(iso) - now) / 1000;
  if (!Number.isFinite(seconds) || seconds < 60) return 'in under a minute';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `in ${minutes} min`;
  return `in ${Math.round(minutes / 60)} h`;
}

export function formatTime(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Upper-cases the first letter for display: "aja" → "Aja" (#141). The rest is
 * left as typed, and the stored value never changes. Works on the first code
 * point, so an emoji or accented letter at the start isn't split.
 */
export function capitalise(text: string): string {
  const [first = '', ...rest] = text;
  return first.toUpperCase() + rest.join('');
}

/** "327334bf…1152" */
export function shortId(jobId: string): string {
  return jobId.length > 12 ? `${jobId.slice(0, 8)}…${jobId.slice(-4)}` : jobId;
}
