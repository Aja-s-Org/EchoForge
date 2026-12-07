import { useEffect, useId, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { ApiError } from '../api/errors';
import type { CreditSummary, EnhanceEstimate, EnhanceMode } from '../api/types';
import { ACCEPT_ATTRIBUTE, audioDuration, MAX_SAMPLE_BYTES, sampleContentType } from '../lib/audio';
import { formatApprox, formatClock, formatMinutes } from '../lib/format';
import { useServices } from '../state/AppContext';
import { jobHref, navigate } from '../state/useRoute';
import { AlertIcon, ClockIcon, CloseIcon, NoteIcon, UploadIcon } from './icons';
import { submitError } from './UploadPanel';

/** The enhancement modes (#162). More (strong denoise, remove music, restore) will follow. */
export const ENHANCE_MODES: ReadonlyArray<{ value: EnhanceMode; label: string; help: string }> = [
  {
    value: 'denoise',
    label: 'Remove background noise',
    help: 'Takes out steady and changing noise (traffic, fans, chatter, room hum) and keeps the voice.',
  },
];

type Phase = 'idle' | 'uploading' | 'queuing';

interface ChosenFile {
  file: File;
  /** Seconds, once the browser has read the file's length; null if it can't. */
  duration?: number | null;
}

/** Why a file can't be enhanced, or undefined if it can. */
export function recordingProblem(file: { name: string; type: string; size: number }): string | undefined {
  if (!sampleContentType(file)) return 'Use a WAV, MP3, FLAC or OGG recording.';
  if (file.size === 0) return 'That file is empty.';
  if (file.size > MAX_SAMPLE_BYTES) return 'That file is over 50 MB. Try a shorter or compressed (MP3, OGG) recording.';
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
        if (current) setEstimateError(submitError(caught));
      });
    return () => {
      current = false;
    };
  }, [api, mode, duration]);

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
    const seconds = (await audioDuration(file)) ?? null;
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
      setError(submitError(caught));
      if (caught instanceof ApiError && caught.status === 402) onCreditsChanged?.();
    } finally {
      setPhase('idle');
    }
  };

  const modeInfo = ENHANCE_MODES.find((option) => option.value === mode) ?? ENHANCE_MODES[0]!;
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
                  <p className="dropzone-hint">WAV, MP3, FLAC or OGG · up to 50 MB</p>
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
            {modeInfo.help} The result is a 48 kHz WAV file.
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
