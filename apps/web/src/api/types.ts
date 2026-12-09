/** Response and request shapes of the EchoForge API (see https://aja-s-org.github.io/EchoForge/api/reference). */

export type JobStatus =
  | 'queued'
  | 'dispatched'
  | 'running'
  | 'transcribing'
  | 'generating'
  | 'uploading'
  | 'completed'
  | 'failed';

export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set(['completed', 'failed']);

export interface WebSession {
  token: string;
  /** ISO time the token stops working (it can still be refreshed for a while after). */
  expiresAt: string;
}

export interface UploadTicket {
  uploadUrl: string;
  /** Storage key to pass unchanged to /voice/clone. */
  fileName: string;
  method: 'POST';
  uploadFields: Record<string, string>;
  expiresAt: string;
}

export interface CloneRequest {
  voiceSampleFile: string;
  transcription: string;
  language?: string;
  /** 0.25 to 2.0; the API uses 0.5 when left out (#121). */
  expressiveness?: number;
  /** 0 to 1.0; the API uses 0.5 when left out (#121). */
  pacing?: number;
  /** Optional DeepFilterNet denoising of the first ten seconds of the sample (#163). */
  sampleCleanup?: 'off' | 'denoise';
  /** Sample duration measured by the browser; required when cleanup is denoise. */
  sampleDurationSeconds?: number;
  /** The ticked voice-consent box (#119); admins send none. */
  voiceConsent?: { accepted: true; version: string };
}

export interface CloneAccepted {
  jobId: string;
  status: JobStatus;
  /** Seconds from the start of execution to the result, excluding queue time. */
  estimatedTime?: number;
}

export interface JobStatusResponse {
  jobId: string;
  /** `enhance` for an enhancement job (#162); missing for a clone. */
  kind?: 'enhance';
  enhancement?: { mode: EnhanceMode; durationSeconds: number; sampleRate: number; fileName?: string };
  sampleCleanup?: { mode: 'denoise'; durationSeconds: number };
  /**
   * An enhancement's original recording, listen-only, for the before/after
   * player (#162). It expires within minutes; `ApiClient.originalPlayback`
   * signs a fresh link, so this only says the original is still there.
   */
  originalPlaybackUrl?: string;
  status: JobStatus;
  /** Current estimate may increase when a GPU task falls back to CPU (#73). */
  estimatedTime?: number;
  /**
   * How far along the clone is, 0 to 100, worked out by the API across every
   * part (#132). Absent for a failed clone.
   */
  progress?: number;
  downloadUrl?: string;
  expiresAt?: string;
  /** Listen-only link for an anonymous visitor's finished clone (#115). */
  playbackUrl?: string;
  playbackExpiresAt?: string;
  /**
   * False for an anonymous visitor: the result plays in the page, and signing
   * up unlocks the download (#115). Older APIs leave it out (downloadable).
   */
  downloadable?: boolean;
  /** A short message for a failed clone; the raw worker error stays server side. */
  error?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ResultDownload {
  downloadUrl: string;
  expiresAt: string;
}

/** A short-lived `inline` link for the in-page player (#115). */
export interface ResultPlayback {
  playbackUrl: string;
  expiresAt: string;
}

/** GET /voice/credits (#115). One credit is one minute of generated audio. */
export interface CreditSummary {
  scope: 'account' | 'anonymous' | 'service';
  unlimited: boolean;
  allowanceSeconds?: number;
  usedSeconds?: number;
  remainingSeconds?: number;
  /** ISO time of the next 00:00 UTC, when daily minutes reset. */
  resetsAt?: string;
}

/** POST /voice/history/claim (#115). */
export interface ClaimResult {
  claimedJobs: number;
  transferredSeconds: number;
  /** False when some clones weren't moved this time; claim again shortly. */
  complete?: boolean;
}

/** Enhancement modes (#162): `denoise`, `strong_denoise` (#168), `remove_music` (#169), `restore` (#170). */
export type EnhanceMode = 'denoise' | 'strong_denoise' | 'remove_music' | 'restore';

/** POST /voice/enhance (#162). */
export interface EnhanceRequest {
  /** Upload key from request-upload. */
  audioFile: string;
  mode: EnhanceMode;
  /** The recording's length as the browser measured it; credits are reserved from it. */
  durationSeconds: number;
  /** Sample rate of the result; the API uses 48000 when left out. */
  sampleRate?: 16000 | 22050 | 24000 | 44100 | 48000;
}

export interface EnhanceAccepted {
  jobId: string;
  status: JobStatus;
  estimatedTime: number;
  /** Credit seconds held now, charged on success and returned on failure. */
  creditSeconds: number;
}

/** GET /voice/enhance/estimate (#162). */
export interface EnhanceEstimate {
  mode: EnhanceMode;
  durationSeconds: number;
  /** Seconds from the start of the job to the result. */
  estimatedSeconds: number;
  /** Credit seconds (seconds of audio from the balance) it uses. */
  creditSeconds: number;
  creditRate: number;
  /** The longest recording this deployment enhances. */
  maxDurationSeconds: number;
  backend: 'cpu' | 'gpu';
}
