import { useEffect, useRef, useState } from 'react';
import { formatClock } from '../lib/format';
import { useServices } from '../state/AppContext';
import { accountHref } from '../state/useRoute';
import { DownloadIcon, PauseIcon, PlayIcon } from './icons';

/** Fixed bar heights for the decorative waveform: [top, bottom] in a 32-high box. */
const WAVE = [
  10, 6, 12, 4, 9, 13, 7, 11, 5, 10, 14, 8, 3, 10, 12, 6, 9, 13, 5, 10, 7, 12, 4, 9, 14,
  8, 11, 5, 9, 13, 7, 10, 6, 12, 9, 14, 10, 12, 15,
];

function Waveform({ played }: { played: number }) {
  const step = 240 / WAVE.length;
  return (
    <svg className="waveform" viewBox="0 0 240 32" preserveAspectRatio="none" aria-hidden="true">
      {WAVE.map((top, index) => {
        const x = step * index + step / 2;
        const on = index / WAVE.length < played;
        return (
          <path
            key={index}
            d={`M${x} ${top}V${32 - top}`}
            style={{ stroke: 'var(--waveform)' }}
            strokeOpacity={on ? 1 : 0.45}
            strokeWidth="3"
            strokeLinecap="round"
          />
        );
      })}
    </svg>
  );
}

/**
 * Play and download for a finished clone. Signed links expire, so each
 * action asks the API for a fresh one instead of reusing the status
 * response's link: an inline playback link to listen, a download link to
 * save. Anonymous visitors only listen (#115): instead of the download
 * button they get a sign-up link, which unlocks downloads of their clones.
 *
 * With `loadPlayback` and `playOnly` it is just a player for another
 * recording, such as an enhancement's original (#162), with the same
 * fresh-link-on-play handling.
 */
export function ResultActions({
  jobId,
  compact = false,
  downloadable = false,
  onError,
  loadPlayback,
  playOnly = false,
  label,
}: {
  jobId: string;
  compact?: boolean;
  /** False for an anonymous visitor's clone (from the job status). */
  downloadable?: boolean;
  onError?: (message: string) => void;
  /** Signs a fresh playback link; the result's by default. */
  loadPlayback?: () => Promise<{ playbackUrl: string }>;
  /** A player only: no download or sign-up button. */
  playOnly?: boolean;
  /** Accessible name of the player's audio element. */
  label?: string;
}) {
  const { api } = useServices();
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState<'play' | 'download'>();
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState<number>();

  useEffect(() => {
    const element = audio.current;
    return () => element?.pause();
  }, []);

  const togglePlay = async () => {
    const element = audio.current;
    if (!element) return;
    if (playing) {
      element.pause();
      return;
    }
    try {
      if (!element.src) {
        setLoading('play');
        element.src = (await (loadPlayback ? loadPlayback() : api.playback(jobId))).playbackUrl;
      }
      await element.play();
    } catch {
      element.removeAttribute('src');
      onError?.(
        playOnly
          ? 'Could not play the recording. Try again in a moment.'
          : downloadable
            ? 'Could not play the result. Try again, or download it.'
            : 'Could not play the result. Try again in a moment.'
      );
    } finally {
      setLoading(undefined);
    }
  };

  const download = async () => {
    try {
      setLoading('download');
      const link = document.createElement('a');
      // The link is signed with Content-Disposition: attachment, so the
      // browser saves the file instead of leaving the page.
      link.href = (await api.result(jobId)).downloadUrl;
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
    } catch {
      onError?.('Could not get a download link. Try again in a moment.');
    } finally {
      setLoading(undefined);
    }
  };

  const played = duration ? position / duration : 0;

  return (
    <div className={`result-actions${compact ? ' is-compact' : ''}`}>
      <div className="player">
        <button
          type="button"
          className="btn-round"
          aria-label={playing ? 'Pause' : 'Play'}
          onClick={() => void togglePlay()}
          disabled={loading === 'play'}
        >
          {loading === 'play' ? <span className="spinner" aria-hidden="true" /> : playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <Waveform played={played} />
        <span className="mono small muted player-time">
          {duration ? `${formatClock(position)} / ${formatClock(duration)}` : '—:——'}
        </span>
        <audio
          ref={audio}
          preload="none"
          aria-label={label}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => {
            setPlaying(false);
            setPosition(0);
          }}
          onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
          onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
          onError={(event) => {
            // An expired link: drop it so the next play fetches a new one.
            if (event.currentTarget.getAttribute('src')) event.currentTarget.removeAttribute('src');
            setPlaying(false);
          }}
        />
      </div>
      {playOnly ? null : downloadable ? (
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => void download()}
          disabled={loading === 'download'}
        >
          {loading === 'download' ? <span className="spinner" aria-hidden="true" /> : <DownloadIcon size={16} />}
          WAV
        </button>
      ) : (
        <a
          className="btn btn-outline"
          href={accountHref('sign-up')}
          title="Sign up or log in to download your clones"
        >
          Sign up to download
        </a>
      )}
    </div>
  );
}
