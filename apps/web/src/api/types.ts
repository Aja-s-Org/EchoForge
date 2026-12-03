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
  method: 'PUT' | 'POST';
  uploadHeaders?: Record<string, string>;
  uploadFields?: Record<string, string>;
  expiresAt: string;
}

export interface CloneRequest {
  voiceSampleFile: string;
  transcription: string;
  language?: string;
}

export interface CloneAccepted {
  jobId: string;
  status: JobStatus;
  /** Seconds from the start of execution to the result, excluding queue time. */
  estimatedTime?: number;
}

export interface JobProgress {
  stage: string;
  current?: number;
  total?: number;
}

export interface JobPart extends JobProgress {
  part: number;
}

export interface JobStatusResponse {
  jobId: string;
  status: JobStatus;
  /** Current estimate may increase when a GPU task falls back to CPU (#73). */
  estimatedTime?: number;
  progress?: JobProgress;
  parts?: JobPart[];
  downloadUrl?: string;
  expiresAt?: string;
  error?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
}

export interface ResultDownload {
  downloadUrl: string;
  expiresAt: string;
}
