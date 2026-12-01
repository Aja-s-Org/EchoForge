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

export function formatTime(iso: string | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** "327334bf…1152" */
export function shortId(jobId: string): string {
  return jobId.length > 12 ? `${jobId.slice(0, 8)}…${jobId.slice(-4)}` : jobId;
}
