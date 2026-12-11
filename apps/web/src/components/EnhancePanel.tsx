import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { ApiError } from '../api/errors';
import type { CreditSummary, EnhanceEstimate, EnhanceMode } from '../api/types';
import { ACCEPT_ATTRIBUTE, MAX_SAMPLE_BYTES, recordingDuration, sampleContentType } from '../lib/audio';
import { formatApprox, formatClock, formatMinutes } from '../lib/format';
import { useServices } from '../state/AppContext';
import { jobHref, navigate } from '../state/useRoute';
import { AlertIcon, ClockIcon, CloseIcon, NoteIcon, UploadIcon } from './icons';
import { submitError } from './UploadPanel';

/** The enhancement modes (#162, #168, #169, #170). */
export const ENHANCE_MODES: ReadonlyArray<{ value: EnhanceMode; label: string; help: string }> = [
  {
    value: 'denoise',
    label: 'Remove background noise',
    help: 'Takes out steady and changing noise (traffic, fans, chatter, room hum) and keeps the voice.',
  },
  {
    value: 'strong_denoise',
    label: 'Remove heavy background noise',
    help: 'Stronger cleanup for loud or changing noise when the standard option is not enough. Slower and uses more credits.',
  },
  {
    value: 'remove_music',
    label: 'Remove background music',
    help: 'Takes out music playing behind the speaker and keeps the voice. Singing in the music counts as voice and stays. Slower than removing noise.',
  },
  {
    value: 'restore',
    label: 'Restore degraded speech',
    help: 'Regenerates speech detail instead of only filtering noise. For muffled, band-limited, clipped or reverberant recordings; generated details may differ from the original. Slower than the other options.',
  },
];

const ENHANCE_MODE_SUMMARIES: Record<EnhanceMode, string> = {
  denoise: 'noise removed',
  strong_denoise: 'heavy noise removed',
  remove_music: 'music removed',
  restore: 'speech restored',
};

/**
 * What a mode did to a recording, for job lists: "Enhance · music removed".
 * A mode this build doesn't know (a newer API) is just "enhanced".
 */
export function enhanceModeSummary(mode: string): string {
  return (ENHANCE_MODE_SUMMARIES as Record<string, string | undefined>)[mode] ?? 'enhanced';
}

type Phase = 'idle' | 'uploading' | 'queuing';

interface ChosenFile {
  file: File;
  /** Seconds, once the browser has read the file's length; null if it can't. */
  duration?: number | null;
}

/** The upload limit in MB (VOICE_SAMPLE_MAX_BYTES), for messages. */
const MAX_MB = Math.round(MAX_SAMPLE_BYTES / 1024 / 1024);

/**
 * The selected mode's maximum duration; the estimate supplies the deployment's
 * exact figure once a file is chosen.
 */
const DEFAULT_MAX_DURATION = "the selected mode's limit";

/**
 * Why a file can't be enhanced, or undefined if it can. Checked before
 * anything is uploaded: storage refuses a file over the size limit.
 */
export function recordingProblem(file: { name: string; type: string; size: number }): string | undefined {
  if (!sampleContentType(file)) return 'Use a WAV, MP3, FLAC or OGG recording.';
  if (file.size === 0) return 'That file is empty.';
  if (file.size > MAX_SAMPLE_BYTES) {
    return (
      `That file is ${(file.size / 1024 / 1024).toFixed(0)} MB; uploads can be up to ${MAX_MB} MB. ` +
      'Save long recordings as MP3 (or OGG): an hour of speech as a 64 kbps MP3 is about 29 MB, ' +
      `while a WAV file reaches ${MAX_MB} MB after about 4½ minutes.`
    );
  }
  return undefined;
}

/**
 * Standalone voice enhancement (#162): upload a recording, pick what to fix,
 * see the time and minutes it takes, and start it. The job then appears in
 * the list with the clones, and its page has a before/after player.
 */
export function EnhancePanel({
  credits,
  onCreditsChanged,
  onStarted,
}: {
  /** Minutes of audio left (#115); undefined until the tab has a session. */
  credits?: CreditSummary;
  /** Re-read the balance, e.g. after the API refused a job for it. */
  onCreditsChanged?: () => void;
  onStarted?: (jobId: string) => void;
}) {
  const { api, jobs } = useServices();
  const ids = { file: useId(), mode: useId(), modeHelp: useId(), status: useId() };
  const fileInput = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<ChosenFile>();
  const [fileError, setFileError] = useState<string>();
  const [mode, setMode] = useState<EnhanceMode>('denoise');
  const [estimate, setEstimate] = useState<EnhanceEstimate>();
  const [estimateError, setEstimateError] = useState<string>();
  // Bumped by "Retry" to ask for the estimate again after a failure.
  const [estimateAttempt, setEstimateAttempt] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string>();

  const duration = chosen?.duration ?? undefined;

  // Ask the API what it takes once the length is known, or the mode changes.
  useEffect(() => {
    setEstimate(undefined);
    setEstimateError(undefined);
    if (duration === undefined || duration <= 0) return;
    let current = true;
    api
      .enhanceEstimate(mode, Number(duration.toFixed(3)))
      .then((result) => {
        if (current) setEstimate(result);
      })
      .catch((caught: unknown) => {
        if (current) setEstimateError(submitError(caught, 'enhance'));
      });
    return () => {
      current = false;
    };
  }, [api, mode, duration, estimateAttempt]);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setError(undefined);
    const problem = recordingProblem(file);
    if (problem) {
      setFileError(problem);
      setChosen(undefined);
      return;
    }
    setFileError(undefined);
    setChosen({ file });
    // The worker refuses a recording much longer than this, so an MP3 (whose
    // header length is an estimate) is measured from its frame headers.
    const seconds = (await recordingDuration(file)) ?? null;
    setChosen((current) => (current?.file === file ? { file, duration: seconds } : current));
  };

  const clear = () => {
    setChosen(undefined);
    if (fileInput.current) fileInput.current.value = '';
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void pick(event.dataTransfer.files[0]);
  };

  const busy = phase !== 'idle';
  const tooLong = estimate !== undefined && estimate.durationSeconds > estimate.maxDurationSeconds;
  const remaining = credits && !credits.unlimited ? credits.remainingSeconds : undefined;
  const short = estimate !== undefined && remaining !== undefined && estimate.creditSeconds > remaining;
  const unreadable = chosen?.duration === null;
  const ready = Boolean(chosen && estimate) && !tooLong && !busy;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!chosen || !estimate || !ready) return;
    const contentType = sampleContentType(chosen.file);
    if (!contentType) return;
    setError(undefined);
    try {
      setPhase('uploading');
      const ticket = await api.requestUpload(chosen.file.name, contentType);
      await api.upload(ticket, chosen.file);
      setPhase('queuing');
      const accepted = await api.enhance({
        audioFile: ticket.fileName,
        mode,
        durationSeconds: estimate.durationSeconds,
      });
      jobs.add({
        jobId: accepted.jobId,
        kind: 'enhance',
        title: chosen.file.name,
        voice: chosen.file.name,
        script: '',
        language: '',
        durationSeconds: estimate.durationSeconds,
        createdAt: new Date().toISOString(),
        estimatedTime: accepted.estimatedTime,
      });
      clear();
      onCreditsChanged?.();
      onStarted?.(accepted.jobId);
      navigate(jobHref(accepted.jobId));
    } catch (caught) {
      setError(submitError(caught, 'enhance'));
      if (caught instanceof ApiError && caught.status === 402) onCreditsChanged?.();
    } finally {
      setPhase('idle');
    }
  };

  const modeInfo = ENHANCE_MODES.find((option) => option.value === mode);
  const buttonLabel =
    phase === 'uploading' ? 'Uploading recording…' : phase === 'queuing' ? 'Starting…' : 'Start enhancing';

  let statusText: string;
  if (!chosen) statusText = 'Add a recording to start';
  else if (unreadable) statusText = 'This browser can’t read the recording’s length. Try a WAV or MP3 file.';
  else if (estimateError) statusText = estimateError;
  else if (!estimate) statusText = 'Working out the time and cost…';
  else if (tooLong)
    statusText = `This recording is ${formatClock(estimate.durationSeconds)} long; the longest that can be enhanced is ${formatClock(estimate.maxDurationSeconds)}.`;
  else statusText = `Takes ${formatApprox(estimate.estimatedSeconds)} once it starts`;

  return (
    <section aria-labelledby="enhance-title" className="stack-24">
      <div className="stack-8">
        <h1 id="enhance-title" className="page-title">
          Enhance a recording
        </h1>
        <p className="lede">
          Clean up speech recorded somewhere noisy. Upload the recording, choose what to fix, and
          download the cleaned version. Nothing is cloned and no voice is copied.
        </p>
      </div>

      <form className="panel clone-form" onSubmit={submit} aria-describedby={ids.status}>
        <div className="clone-step clone-step-voice">
          <div className="step-heading">
            <span className="step-badge" aria-hidden="true">
              1
            </span>
            <h2 className="step-title">Recording</h2>
          </div>
          <div
            className={`dropzone${dragging ? ' is-dragging' : ''}${chosen ? ' has-file' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              if (!busy) setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={busy ? (event) => event.preventDefault() : onDrop}
          >
            <input
              ref={fileInput}
              id={ids.file}
              className="visually-hidden"
              type="file"
              tabIndex={-1}
              aria-label="Recording to enhance"
              accept={ACCEPT_ATTRIBUTE}
              disabled={busy}
              onChange={(event) => void pick(event.target.files?.[0])}
            />
            {chosen ? (
              <>
                <div className="dropzone-icon">
                  <NoteIcon size={26} />
                </div>
                <div className="stack-4 center">
                  <p className="dropzone-title file-name" title={chosen.file.name}>
                    {chosen.file.name}
                  </p>
                  <p className="dropzone-hint mono">
                    {typeof chosen.duration === 'number' ? formatClock(chosen.duration) : '…'} ·{' '}
                    {(chosen.file.size / 1024 / 1024).toFixed(1)} MB
                  </p>
                </div>
                <div className="row-8">
                  <button
                    type="button"
                    className="btn btn-ghost"
                    disabled={busy}
                    onClick={() => fileInput.current?.click()}
                  >
                    Choose another
                  </button>
                  <button
                    type="button"
                    className="btn btn-icon"
                    aria-label="Remove recording"
                    disabled={busy}
                    onClick={clear}
                  >
                    <CloseIcon size={18} />
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="dropzone-icon">
                  <UploadIcon size={28} strokeWidth={1.8} />
                </div>
                <div className="stack-4 center">
                  <p className="dropzone-title">{dragging ? 'Release to use this recording' : 'Drop an audio file here'}</p>
                  <p className="dropzone-hint">
                    WAV, MP3, FLAC or OGG · up to {MAX_MB} MB and {DEFAULT_MAX_DURATION}
                  </p>
                  <p className="dropzone-hint">For recordings over a few minutes, use MP3: WAV files reach {MAX_MB} MB after about 4½ minutes.</p>
                </div>
                <button type="button" className="btn btn-primary" onClick={() => fileInput.current?.click()}>
                  <NoteIcon size={18} />
                  Choose audio file
                </button>
              </>
            )}
            {fileError && (
              <p className="field-note error" role="alert">
                {fileError}
              </p>
            )}
          </div>
        </div>

        <div className="clone-step clone-step-script">
          <div className="step-heading">
            <span className="step-badge" aria-hidden="true">
              2
            </span>
            <label htmlFor={ids.mode} className="step-title">
              What should it fix?
            </label>
          </div>
          <select
            id={ids.mode}
            className="select"
            value={mode}
            disabled={busy}
            aria-describedby={ids.modeHelp}
            onChange={(event) => setMode(event.target.value as EnhanceMode)}
          >
            {ENHANCE_MODES.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <p id={ids.modeHelp} className="field-note">
            {modeInfo?.help} The result is a 48 kHz WAV file.
          </p>

          {estimate && !tooLong && (
            <div className="credit-balance small" aria-live="polite" data-testid="enhance-estimate">
              <p className="muted">
                Takes {formatApprox(estimate.estimatedSeconds)} once it starts.{' '}
                {credits?.unlimited ? null : (
                  <>
                    Uses <strong>{formatMinutes(estimate.creditSeconds)}</strong> of audio
                    {remaining !== undefined ? <>, of {formatMinutes(remaining)} left</> : null}.
                  </>
                )}
              </p>
              {short && <p className="field-note warn">That is more than you have left.</p>}
            </div>
          )}

          <p className="field-note subtle">
            The recording is uploaded for this job only and deleted from the server within about a
            day. Only enhance recordings you have the right to use.
          </p>

          <div className="row-between submit-row">
            <p id={ids.status} className={`form-status${error ? ' is-error' : ''}`} role="status">
              {error ? (
                <>
                  <AlertIcon size={16} />
                  {error}
                </>
              ) : (
                <>
                  <ClockIcon size={16} />
                  {statusText}
                  {estimateError && !unreadable && (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => setEstimateAttempt((attempt) => attempt + 1)}
                    >
                      Retry
                    </button>
                  )}
                </>
              )}
            </p>
            <button type="submit" className="btn btn-primary btn-lg" disabled={!ready} aria-busy={busy}>
              {busy && <span className="spinner" aria-hidden="true" />}
              {buttonLabel}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
