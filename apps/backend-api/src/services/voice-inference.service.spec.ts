import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VoiceInferenceError, VoiceInferenceService } from './voice-inference.service.js';

const request = {
  voiceSample: Buffer.from('RIFF....WAVE'),
  voiceSampleFileName: 'sample.wav',
  text: 'Hello there',
  language: 'fr',
  expressiveness: 1.5,
  pacing: 0,
};

function audioResponse(audio = Buffer.from('wav bytes'), sampleRate = '24000'): Response {
  return new Response(new Uint8Array(audio), { status: 200, headers: { 'X-Sample-Rate': sampleRate } });
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

describe('VoiceInferenceService', () => {
  const fetchMock = vi.fn();
  let service: VoiceInferenceService;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('VOICE_INFERENCE_URL', 'https://voice-inference.example.com/');
    service = new VoiceInferenceService();
    service.sleep = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  function cloneCalls() {
    return fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/v1/clone'));
  }

  it('is not configured without VOICE_INFERENCE_URL', async () => {
    vi.stubEnv('VOICE_INFERENCE_URL', '');

    expect(service.isConfigured).toBe(false);
    await expect(service.clone(request)).rejects.toThrow('Voice inference service is not configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the sample and fields as multipart form data', async () => {
    fetchMock.mockResolvedValue(audioResponse());

    const result = await service.clone(request);

    expect(result).toEqual({ audio: Buffer.from('wav bytes'), sampleRate: 24000 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://voice-inference.example.com/v1/clone');
    expect(init.method).toBe('POST');
    expect(init.headers).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.dispatcher).toBeInstanceOf(Agent);
    const form = init.body as FormData;
    expect(form.get('text')).toBe('Hello there');
    expect(form.get('language')).toBe('fr');
    expect(form.get('expressiveness')).toBe('1.5');
    // 0 is a real setting (least accent), not "missing".
    expect(form.get('pacing')).toBe('0');
    const sample = form.get('voice_sample') as File;
    expect(sample.name).toBe('sample.wav');
    expect(Buffer.from(await sample.arrayBuffer())).toEqual(request.voiceSample);
  });

  it('leaves out optional fields that are not set', async () => {
    fetchMock.mockResolvedValue(audioResponse());

    await service.clone({ ...request, language: undefined, expressiveness: undefined, pacing: undefined });

    const form = fetchMock.mock.calls[0][1].body as FormData;
    for (const field of ['language', 'expressiveness', 'pacing', 'sample_transcript', 'speed']) {
      expect(form.has(field)).toBe(false);
    }
  });

  it('reports the service error detail', async () => {
    fetchMock.mockResolvedValue(jsonResponse(400, { detail: 'voice_sample is not a supported audio file' }));

    const error = await service.clone(request).catch((e) => e);

    expect(error).toBeInstanceOf(VoiceInferenceError);
    expect(error.status).toBe(400);
    expect(error.message).toBe('Voice inference failed (400): voice_sample is not a supported audio file');
  });

  it('retries while the service reports the model is loading', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { detail: 'Model is still loading' }, { 'Retry-After': '30' }))
      .mockResolvedValueOnce(audioResponse());

    await expect(service.clone(request)).resolves.toMatchObject({ sampleRate: 24000 });

    expect(cloneCalls()).toHaveLength(2);
    expect(service.sleep).toHaveBeenCalledWith(30_000);
  });

  it('gives up after the last attempt', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(503, { detail: 'Model is still loading' }));

    await expect(service.clone(request)).rejects.toThrow('Voice inference failed (503): Model is still loading');
    expect(cloneCalls()).toHaveLength(service.maxAttempts);
  });

  it('reuses one connection pool per timeout', async () => {
    fetchMock.mockImplementation(async () => audioResponse());

    await service.clone(request);
    await service.clone(request);
    vi.stubEnv('VOICE_INFERENCE_TIMEOUT_MS', '1200000');
    await service.clone(request);

    const [first, second, third] = cloneCalls().map(([, init]) => init.dispatcher);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });

  describe('against a real HTTP server', () => {
    let server: Server;
    let respondAfterMs: number;

    beforeEach(async () => {
      vi.unstubAllGlobals(); // use the real fetch
      respondAfterMs = 0;
      server = createServer((req, res) => {
        req.resume();
        req.on('end', () =>
          setTimeout(() => res.writeHead(200, { 'X-Sample-Rate': '24000' }).end('wav bytes'), respondAfterMs),
        );
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      vi.stubEnv('VOICE_INFERENCE_URL', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve));
    });

    it('sends the request through the connection pool with the configured timeouts', async () => {
      respondAfterMs = 300;
      vi.stubEnv('VOICE_INFERENCE_TIMEOUT_MS', '5000');

      await expect(service.clone(request)).resolves.toEqual({ audio: Buffer.from('wav bytes'), sampleRate: 24000 });
    });

    it('gives up when no response headers arrive within the timeout', async () => {
      respondAfterMs = 2000;
      vi.stubEnv('VOICE_INFERENCE_TIMEOUT_MS', '200');

      await expect(service.clone(request)).rejects.toThrow();
    });
  });

});
