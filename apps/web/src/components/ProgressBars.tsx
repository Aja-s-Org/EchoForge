import type { Bar, Tone } from '../lib/jobView';

/** One bar per part (or a single bar); an unknown amount shows as a moving stripe. */
export function ProgressBars({ bars, tone }: { bars: Bar[]; tone: Tone }) {
  if (bars.length === 0) return null;
  return (
    <div className="bars" style={{ gridTemplateColumns: `repeat(${bars.length}, minmax(0, 1fr))` }}>
      {bars.map((bar, index) => (
        <div
          key={index}
          className={`bar tone-${tone}${bar.fraction === undefined ? ' is-indeterminate' : ''}`}
          role="progressbar"
          aria-label={bar.label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={bar.fraction === undefined ? undefined : Math.round(bar.fraction * 100)}
        >
          {bar.fraction !== undefined && (
            <span className="bar-fill" style={{ width: `${Math.round(bar.fraction * 100)}%` }} />
          )}
        </div>
      ))}
    </div>
  );
}
