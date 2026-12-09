import {
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
} from 'react';
import { ApiError, isLoginRenewalError } from '../api/errors';
import { TurnstileError } from '../api/turnstile';
import type { CreditSummary } from '../api/types';
import { sampleCleanupCreditSeconds } from '../lib/creditEstimate';
import { CreditBalance } from './CreditBalance';
import {
  ACCEPT_ATTRIBUTE,
  audioDuration,
  sampleContentType,
  sampleProblem,
} from '../lib/audio';
import { measureSampleNoise, type SampleNoise } from '../lib/sampleNoise';
import { formatClock, formatCount } from '../lib/format';
import {
  VOICE_CONSENT_OUTDATED,
  VOICE_CONSENT_OUTDATED_MESSAGE,
  VOICE_CONSENT_REQUIRED,
  VOICE_CONSENT_REQUIRED_MESSAGE,
  VOICE_CONSENT_TEXT,
  VOICE_CONSENT_VERSION,
} from '../lib/voiceConsent';
import { useServices } from '../state/AppContext';
import { titleFromScript } from '../state/jobStore';
import { AlertIcon, ClockIcon, CloseIcon, NoteIcon, UploadIcon } from './icons';

export const MAX_SCRIPT_CHARS = 5000;

/**
 * The languages Chatterbox clones in (#121), as the API's CLONE_LANGUAGES:
 * English first, then by name. Japanese is left out (the worker images
 * leave out the GPL-3.0 reader it needs).
 */
export const LANGUAGES = [
  { code: 'en', label: 'English' },
  { code: 'ar', label: 'Arabic' },
  { code: 'zh', label: 'Chinese' },
  { code: 'da', label: 'Danish' },
  { code: 'nl', label: 'Dutch' },
  { code: 'fi', label: 'Finnish' },
  { code: 'fr', label: 'French' },
  { code: 'de', label: 'German' },
  { code: 'el', label: 'Greek' },
  { code: 'he', label: 'Hebrew' },
  { code: 'hi', label: 'Hindi' },
  { code: 'it', label: 'Italian' },
  { code: 'ko', label: 'Korean' },
  { code: 'ms', label: 'Malay' },
  { code: 'no', label: 'Norwegian' },
  { code: 'pl', label: 'Polish' },
  { code: 'pt', label: 'Portuguese' },
  { code: 'ru', label: 'Russian' },
  { code: 'es', label: 'Spanish' },
  { code: 'sw', label: 'Swahili' },
  { code: 'sv', label: 'Swedish' },
  { code: 'tr', label: 'Turkish' },
] as const;

/** The two sliders (#121), with the API's ranges and defaults. */
export const EXPRESSIVENESS = { min: 0.25, max: 2, step: 0.05, default: 0.5 } as const;
export const PACING = { min: 0, max: 1, step: 0.05, default: 0.5 } as const;

/** A script to put back in the form, for "Try again". */
export interface Draft {
  script: string;
  language: string;
  /** Changes on every request, so the same draft can be applied twice. */
  nonce: number;
}

type Phase = 'idle' | 'uploading' | 'queuing';

interface ChosenFile {
  file: File;
  duration?: number;
  /** Undefined until measured, or if the browser couldn't measure it (#189). */
  noise?: SampleNoise;
}

function sampleNote(duration: number | undefined): string | undefined {
  if (duration === undefined) return undefined;
  if (duration < 5)
    return 'Under 5 seconds. A longer clip (5 to 30 s) clones more reliably.';
  if (duration > 30) return 'Only about the first 10 seconds are used.';
  return undefined;
}

/**
 * Explains an API refusal in the words of the form; `tool` names the feature
 * in an outage message (the Enhance page shares this, #162).
 */
export function submitError(error: unknown, tool: 'clone' | 'enhance' = 'clone'): string {
  if (error instanceof TurnstileError) return error.message;
  // The login ended or couldn't be renewed: the clone stopped rather than
  // running anonymously, and the message says what to do.
  if (isLoginRenewalError(error)) return error.message;
  if (!(error instanceof ApiError)) {
    return 'Could not reach EchoForge. Check your connection and try again.';
  }
  if (error.status === 429) {
    const wait = error.retryAfterSeconds
      ? ` Try again in about ${Math.ceil(error.retryAfterSeconds / 60)} min.`
      : '';
    return `${error.message}${wait}`;
  }
  // The API has a newer consent wording than this page (#119).
  if (error.code === VOICE_CONSENT_OUTDATED) return VOICE_CONSENT_OUTDATED_MESSAGE;
  // The API wanted consent the form didn't send: the login lost admin
  // mid-session, so the refreshed token dropped the group.
  if (error.code === VOICE_CONSENT_REQUIRED) return VOICE_CONSENT_REQUIRED_MESSAGE;
  if (error.status === 503)
    return `${tool === 'enhance' ? 'Enhancing' : 'Cloning'} is unavailable right now. Try again in a few minutes.`;
  if (error.status >= 500)
    return 'EchoForge hit a problem. Try again in a moment.';
  return error.message;
}

export function UploadPanel({
  draft,
  onStarted,
  credits,
  signedIn = false,
  admin = false,
  onCreditsChanged,
}: {
  draft?: Draft;
  onStarted: (jobId: string) => void;
  /** Minutes of audio left (#115); undefined until the tab has a session. */
  credits?: CreditSummary;
  signedIn?: boolean;
  /** Admins (#117) are exempt from the voice-consent box (#119). */
  admin?: boolean;
  /** Re-read the balance, e.g. after the API refused a clone for it. */
  onCreditsChanged?: () => void;
}) {
  const { api, jobs } = useServices();
  const ids = {
    script: useId(),
    lang: useId(),
    expressiveness: useId(),
    expressivenessHelp: useId(),
    pacing: useId(),
    pacingHelp: useId(),
    file: useId(),
    status: useId(),
    consent: useId(),
    cleanup: useId(),
  };
  const fileInput = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<ChosenFile>();
  const [fileError, setFileError] = useState<string>();
  const [script, setScript] = useState('');
  const [language, setLanguage] = useState('en');
  // Kept between clones, so a voice can be tuned over several tries.
  const [expressiveness, setExpressiveness] = useState<number>(EXPRESSIVENESS.default);
  const [pacing, setPacing] = useState<number>(PACING.default);
  const [dragging, setDragging] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState<string>();
  // Unticked by default, again after each clone starts, and whenever the
  // recording changes, since the wording says "this recording" (#119).
  const [consented, setConsented] = useState(false);
  const [sampleCleanup, setSampleCleanup] = useState(false);
  // Set once the user ticks or unticks cleanup themselves, so a noise
  // measurement that arrives later doesn't override their choice (#189).
  const cleanupChosen = useRef(false);
  // The file being measured, so a slow result for an older pick is dropped.
  const latestPick = useRef<File>(undefined);

  useEffect(() => {
    if (!draft) return;
    setScript(draft.script);
    setLanguage(draft.language);
    setError(undefined);
    document
      .getElementById('clone-title')
      ?.scrollIntoView?.({ behavior: 'smooth' });
  }, [draft]);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    const problem = sampleProblem(file);
    setError(undefined);
    setConsented(false);
    setSampleCleanup(false);
    cleanupChosen.current = false;
    latestPick.current = file;
    if (problem) {
      setFileError(problem);
      setChosen(undefined);
      return;
    }
    setFileError(undefined);
    setChosen({ file });
    // Cleanup is suggested only for noisy samples (#189). If the browser
    // can't measure the sample, it stays off with no suggestion, as before.
    const measuring = measureSampleNoise(file).catch(() => undefined);
    const duration = await audioDuration(file);
    setChosen((current) =>
      current?.file === file ? { file, duration } : current
    );
    const noise = await measuring;
    setChosen((current) =>
      current?.file === file ? { ...current, noise } : current
    );
    if (latestPick.current === file && noise && !cleanupChosen.current) {
      setSampleCleanup(noise.noisy);
    }
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void pick(event.dataTransfer.files[0]);
  };

  const trimmed = script.trim();
  const tooLong = script.length > MAX_SCRIPT_CHARS;
  const busy = phase !== 'idle';
  const needsConsent = !admin;
  const ready =
    Boolean(chosen) &&
    trimmed.length > 0 &&
    !tooLong &&
    !busy &&
    (consented || !needsConsent);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!chosen || !ready) return;
    const contentType = sampleContentType(chosen.file);
    if (!contentType) return;
    setError(undefined);
    try {
      setPhase('uploading');
      const ticket = await api.requestUpload(chosen.file.name, contentType);
      await api.upload(ticket, chosen.file);
      setPhase('queuing');
      const accepted = await api.clone({
        voiceSampleFile: ticket.fileName,
        transcription: trimmed,
        language,
        expressiveness,
        pacing,
        sampleCleanup: sampleCleanup ? 'denoise' : 'off',
        ...(sampleCleanup && chosen.duration !== undefined
          ? { sampleDurationSeconds: chosen.duration }
          : {}),
        ...(needsConsent
          ? { voiceConsent: { accepted: true, version: VOICE_CONSENT_VERSION } }
          : {}),
      });
      jobs.add({
        jobId: accepted.jobId,
        title: titleFromScript(trimmed),
        voice: chosen.file.name,
        script: trimmed,
        language,
        createdAt: new Date().toISOString(),
        estimatedTime: accepted.estimatedTime,
        ...(sampleCleanup && chosen.duration !== undefined
          ? {
              sampleCleanup: {
                mode: 'denoise' as const,
                durationSeconds: Math.min(chosen.duration, 10),
              },
            }
          : {}),
      });
      setChosen(undefined);
      setScript('');
      setConsented(false);
      if (fileInput.current) fileInput.current.value = '';
      onStarted(accepted.jobId);
    } catch (caught) {
      setError(submitError(caught));
      if (caught instanceof ApiError && caught.status === 402) onCreditsChanged?.();
    } finally {
      setPhase('idle');
    }
  };

  const note = sampleNote(chosen?.duration);
  const buttonLabel =
    phase === 'uploading'
      ? 'Uploading voice…'
      : phase === 'queuing'
        ? 'Starting…'
        : 'Start cloning';

  return (
    <section aria-labelledby="clone-title" className="stack-24">
      <div className="stack-8">
        <h1 id="clone-title" className="page-title">
          Clone a voice
        </h1>
        <p className="lede">
          Upload a short recording of the voice, then type what it should say.
          Long scripts are split into parts and generated side by side.
        </p>
      </div>

      <form
        className="panel clone-form"
        onSubmit={submit}
        aria-describedby={ids.status}
      >
        <div className="clone-step clone-step-voice">
          <div className="step-heading">
            <span className="step-badge" aria-hidden="true">
              1
            </span>
            <h2 className="step-title">Reference voice</h2>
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
              aria-label="Reference recording"
              accept={ACCEPT_ATTRIBUTE}
              disabled={busy}
              onChange={(event) => void pick(event.target.files?.[0])}
            />
            {dragging ? (
              <>
                <div className="dropzone-icon is-live">
                  <UploadIcon size={28} strokeWidth={1.8} />
                </div>
                <p className="dropzone-title">Release to use this recording</p>
              </>
            ) : chosen ? (
              <>
                <div className="dropzone-icon">
                  <NoteIcon size={26} />
                </div>
                <div className="stack-4 center">
                  <p
                    className="dropzone-title file-name"
                    title={chosen.file.name}
                  >
                    {chosen.file.name}
                  </p>
                  <p className="dropzone-hint mono">
                    {chosen.duration !== undefined
                      ? formatClock(chosen.duration)
                      : '…'}{' '}
                    · {(chosen.file.size / 1024 / 1024).toFixed(1)} MB
                  </p>
                </div>
                {note && <p className="field-note warn">{note}</p>}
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
                    onClick={() => {
                      latestPick.current = undefined;
                      setChosen(undefined);
                      setConsented(false);
                      if (fileInput.current) fileInput.current.value = '';
                    }}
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
                  <p className="dropzone-title">Drop an audio file here</p>
                  <p className="dropzone-hint">
                    WAV, MP3, FLAC or OGG · one speaker · 5 to 30 seconds
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => fileInput.current?.click()}
                >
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
            <label htmlFor={ids.script} className="step-title">
              What should it say?
            </label>
          </div>
          <div className="sample-cleanup-option">
            <label htmlFor={ids.cleanup} className="consent-check">
              <input
                id={ids.cleanup}
                type="checkbox"
                checked={sampleCleanup}
                disabled={
                  busy ||
                  !chosen ||
                  chosen.duration === undefined ||
                  chosen.duration <= 0
                }
                onChange={(event) => {
                  cleanupChosen.current = true;
                  setSampleCleanup(event.target.checked);
                }}
              />
              <span>Clean up my sample (remove background noise)</span>
            </label>
            {chosen?.noise && (
              <p className="field-note">
                {chosen.noise.noisy
                  ? 'This sample has background noise; cleaning it usually gives a cleaner clone.'
                  : 'This sample sounds clean, so cleanup isn’t needed.'}
              </p>
            )}
            <p className="field-note">
              Optional. Denoises, trims silence and normalises the first ten
              seconds. The original upload is kept.{' '}
              {chosen?.duration !== undefined && chosen.duration > 0
                ? `Adds ${sampleCleanupCreditSeconds(chosen.duration)} credit seconds.`
                : 'Choose a sample with a readable duration to see its cost.'}
            </p>
          </div>
          <textarea
            id={ids.script}
            className="script-input"
            placeholder="Paste or type the script…"
            value={script}
            disabled={busy}
            onChange={(event) => setScript(event.target.value)}
            aria-invalid={tooLong}
          />
          <div className="row-between">
            <div className="row-12">
              <label htmlFor={ids.lang} className="muted small">
                Language
              </label>
              <select
                id={ids.lang}
                className="select"
                value={language}
                disabled={busy}
                onChange={(event) => setLanguage(event.target.value)}
              >
                {LANGUAGES.map((option) => (
                  <option key={option.code} value={option.code}>
                    {option.label}
                  </option>
                ))}
              </select>
            </div>
            <span className={`mono small ${tooLong ? 'text-red' : 'subtle'}`}>
              {formatCount(script.length)} / {formatCount(MAX_SCRIPT_CHARS)}{' '}
              characters
            </span>
          </div>
          <div className="voice-sliders">
            <div className="slider-field">
              <div className="row-between">
                <label htmlFor={ids.expressiveness} className="small">
                  Expressiveness
                </label>
                <output htmlFor={ids.expressiveness} className="mono small subtle">
                  {expressiveness.toFixed(2)}
                </output>
              </div>
              <input
                id={ids.expressiveness}
                type="range"
                className="slider"
                min={EXPRESSIVENESS.min}
                max={EXPRESSIVENESS.max}
                step={EXPRESSIVENESS.step}
                value={expressiveness}
                disabled={busy}
                aria-describedby={ids.expressivenessHelp}
                onChange={(event) => setExpressiveness(Number(event.target.value))}
              />
              <p id={ids.expressivenessHelp} className="field-note">
                Higher sounds more emotional and dramatic; lower, calmer. Default 0.50.
              </p>
            </div>
            <div className="slider-field">
              <div className="row-between">
                <label htmlFor={ids.pacing} className="small">
                  Pacing
                </label>
                <output htmlFor={ids.pacing} className="mono small subtle">
                  {pacing.toFixed(2)}
                </output>
              </div>
              <input
                id={ids.pacing}
                type="range"
                className="slider"
                min={PACING.min}
                max={PACING.max}
                step={PACING.step}
                value={pacing}
                disabled={busy}
                aria-describedby={ids.pacingHelp}
                onChange={(event) => setPacing(Number(event.target.value))}
              />
              <p id={ids.pacingHelp} className="field-note">
                Lower is slower and more deliberate, and copies less of the sample’s accent.
                Default 0.50.
              </p>
            </div>
          </div>
          <p className="field-note subtle">
            Every clone carries an inaudible watermark that marks it as AI-generated.
          </p>
          <CreditBalance
            credits={credits}
            signedIn={signedIn}
            script={trimmed}
            cleanupDurationSeconds={
              sampleCleanup ? chosen?.duration : undefined
            }
          />
          {needsConsent && (
            <label htmlFor={ids.consent} className="consent-check">
              <input
                id={ids.consent}
                type="checkbox"
                required
                checked={consented}
                disabled={busy}
                onChange={(event) => setConsented(event.target.checked)}
              />
              <span>{VOICE_CONSENT_TEXT}</span>
            </label>
          )}
          <div className="row-between submit-row">
            <p
              id={ids.status}
              className={`form-status${error ? ' is-error' : ''}`}
              role="status"
            >
              {error ? (
                <>
                  <AlertIcon size={16} />
                  {error}
                </>
              ) : (
                <>
                  <ClockIcon size={16} />
                  {ready || busy
                    ? 'You’ll get a time estimate once it starts'
                    : chosen && trimmed.length > 0 && !tooLong && needsConsent && !consented
                      ? 'Tick the consent box to start'
                      : 'Add a recording and a script to start'}
                </>
              )}
            </p>
            <button
              type="submit"
              className="btn btn-primary btn-lg"
              disabled={!ready}
              aria-busy={busy}
            >
              {busy && <span className="spinner" aria-hidden="true" />}
              {buttonLabel}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}
