import { Injectable, Logger } from '@nestjs/common';
import { Agent } from 'undici';

/**
 * HTTP client for the voice-inference app (apps/voice-inference), used by the
 * local launcher path. AWS runs the worker as an ECS task, so these variables
 * are only set locally.
 *
 * - VOICE_INFERENCE_URL: base URL, e.g. http://localhost:8000
 * - VOICE_INFERENCE_TIMEOUT_MS: per-request timeout (default 10 minutes; CPU
 *   inference is slow). It also sets the connection's headers and body
 *   timeouts, because the app only answers once the whole WAV is ready and
 *   fetch would otherwise give up after undici's default of 5 minutes.
 */

export interface InferenceCloneRequest {
  voiceSample: Buffer;
  voiceSampleFileName: string;
  text: string;
  language?: string;
  /** Chatterbox exaggeration (#121); the app uses 0.5 when it is missing. */
  expressiveness?: number;
  /** Chatterbox cfg_weight (#121); the app uses 0.5 when it is missing. */
  pacing?: number;
}

export interface InferenceCloneResult {
  /** 16-bit PCM WAV file */
  audio: Buffer;
  sampleRate?: number;
}

/** POST /v1/enhance (#162). */
export interface InferenceEnhanceRequest {
  audio: Buffer;
  audioFileName: string;
  mode: string;
  /** Sample rate of the result; the app uses the model's 48 kHz when missing. */
  sampleRate?: number;
  /** The app refuses a recording longer than this. */
  maxDurationSeconds?: number;
  /** Apply the clone-reference cleanup preset: denoise, trim and normalise. */
  sampleCleanup?: boolean;
}

export interface InferenceEnhanceResult {
  /** 16-bit PCM WAV file */
  audio: Buffer;
  sampleRate?: number;
  /** Length of the recording that was enhanced, which credits are charged for. */
  inputDurationMs?: number;
}

function positiveHeader(response: Response, name: string): number | undefined {
  const value = Number(response.headers.get(name));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

export class VoiceInferenceError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'VoiceInferenceError';
  }
}

@Injectable()
export class VoiceInferenceService {
  private readonly logger = new Logger(VoiceInferenceService.name);
  private dispatcher?: { timeoutMs: number; agent: Agent };

  /** Attempts made while the service answers 503 (model still loading). */
  maxAttempts = 3;

  get baseUrl(): string | undefined {
    const url = process.env['VOICE_INFERENCE_URL']?.trim();
    return url ? url.replace(/\/+$/, '') : undefined;
  }

  get isConfigured(): boolean {
    return this.baseUrl !== undefined;
  }

  /** Per-request timeout, also used to detect jobs abandoned by a dead instance. */
  get timeoutMs(): number {
    const value = Number(process.env['VOICE_INFERENCE_TIMEOUT_MS']);
    return Number.isFinite(value) && value > 0 ? value : 10 * 60 * 1000;
  }

  async clone(request: InferenceCloneRequest): Promise<InferenceCloneResult> {
    const response = await this.post('/v1/clone', () => this.buildForm(request));
    return {
      audio: Buffer.from(await response.arrayBuffer()),
      sampleRate: positiveHeader(response, 'x-sample-rate'),
    };
  }

  /** Enhance a recording (#162) with the app's POST /v1/enhance. */
  async enhance(request: InferenceEnhanceRequest): Promise<InferenceEnhanceResult> {
    const response = await this.post('/v1/enhance', () => {
      const form = new FormData();
      form.append('audio', new Blob([new Uint8Array(request.audio)]), request.audioFileName);
      form.append('mode', request.mode);
      if (request.sampleRate !== undefined) {
        form.append('sample_rate', String(request.sampleRate));
      }
      if (request.maxDurationSeconds !== undefined) {
        form.append('max_duration_seconds', String(request.maxDurationSeconds));
      }
      if (request.sampleCleanup) {
        form.append('sample_cleanup', 'true');
      }
      return form;
    });
    return {
      audio: Buffer.from(await response.arrayBuffer()),
      sampleRate: positiveHeader(response, 'x-sample-rate'),
      inputDurationMs: positiveHeader(response, 'x-input-duration-ms'),
    };
  }

  /** POST a fresh form, retrying while the app answers 503 (model loading). */
  private async post(path: string, form: () => FormData): Promise<Response> {
    const baseUrl = this.baseUrl;
    if (!baseUrl) {
      throw new VoiceInferenceError('Voice inference service is not configured (VOICE_INFERENCE_URL)');
    }

    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        body: form(),
        signal: AbortSignal.timeout(this.timeoutMs),
        dispatcher: this.inferenceDispatcher(),
      } as RequestInit);

      if (response.ok) return response;

      if (response.status === 503 && attempt < this.maxAttempts) {
        const delayMs = this.retryDelayMs(response.headers.get('retry-after'));
        this.logger.warn(`Voice inference service is loading; retrying in ${delayMs}ms`);
        await this.sleep(delayMs);
        continue;
      }

      throw new VoiceInferenceError(
        `Voice inference failed (${response.status}): ${await this.errorDetail(response)}`,
        response.status,
      );
    }
  }

  /** Connection pool whose headers and body timeouts match VOICE_INFERENCE_TIMEOUT_MS. */
  private inferenceDispatcher(): Agent {
    const timeoutMs = this.timeoutMs;
    if (this.dispatcher?.timeoutMs !== timeoutMs) {
      void this.dispatcher?.agent.close();
      this.dispatcher = { timeoutMs, agent: new Agent({ headersTimeout: timeoutMs, bodyTimeout: timeoutMs }) };
    }
    return this.dispatcher.agent;
  }

  private buildForm(request: InferenceCloneRequest): FormData {
    const form = new FormData();
    form.append('voice_sample', new Blob([new Uint8Array(request.voiceSample)]), request.voiceSampleFileName);
    form.append('text', request.text);
    if (request.language) form.append('language', request.language);
    if (request.expressiveness !== undefined) {
      form.append('expressiveness', String(request.expressiveness));
    }
    if (request.pacing !== undefined) form.append('pacing', String(request.pacing));
    return form;
  }

  private retryDelayMs(retryAfter: string | null): number {
    const seconds = Number(retryAfter);
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 60) * 1000 : 10_000;
  }

  private async errorDetail(response: Response): Promise<string> {
    try {
      const body = await response.json();
      if (typeof body?.detail === 'string') return body.detail;
    } catch {
      // not JSON
    }
    return response.statusText || 'no details';
  }

  /** Overridable in tests. */
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
