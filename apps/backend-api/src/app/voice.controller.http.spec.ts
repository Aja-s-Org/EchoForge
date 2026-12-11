import 'reflect-metadata';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { INestApplication, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { AddressInfo } from 'node:net';
import { VoiceController } from './voice.controller.js';
import { ACCOUNT_TOKEN_INVALID_CODE } from '../auth/account-token.guard.js';
import {
  ACCOUNT_TOKEN_VERIFIER,
  AccountClaims,
  AccountTokenVerifier,
} from '../auth/cognito-token-verifier.js';
import { WebApiKeyGuard } from '../auth/web-api-key.guard.js';
import { WebSessionService } from '../auth/web-session.service.js';
import { CreditsService } from '../credits/credits.service.js';
import { InMemoryJobStore } from '../jobs/in-memory-job-store.js';
import { InMemoryCloneJobQueue } from '../jobs/job-queue.js';
import { JobQueueService } from '../jobs/job-queue.service.js';
import { DatabaseService } from '../services/database.service.js';
import { AdminAccessService } from '../auth/admin-access.service.js';
import { ErrorHandlerService } from '../services/error-handler.service.js';
import { MetricsService } from '../services/metrics.service.js';
import { StorageService } from '../services/storage.service.js';
import { VoiceService } from '../services/voice.service.js';
import {
  hashClientIp,
  VOICE_CONSENT_OUTDATED_CODE,
  VOICE_CONSENT_REQUIRED_CODE,
  VOICE_CONSENT_VERSION,
} from '../config/voice-consent.js';

const VALID_ID_TOKEN = 'header.payload.valid';
const ADMIN_ID_TOKEN = 'header.payload.admin';
const API_KEY = 'sk_test-api-key-1234';
const CLAIMS: AccountClaims = {
  sub: 'sub-ada',
  username: 'sub-ada',
  email: 'ada@example.com',
  groups: [],
};
const ADMIN_CLAIMS: AccountClaims = {
  sub: 'sub-root',
  username: 'sub-root',
  email: 'root@example.com',
  groups: ['admin'],
};
const CONSENT = { accepted: true, version: VOICE_CONSENT_VERSION };
/** Leaves voiceConsent out of the body (null is sent as a literal null). */
const OMIT = Symbol('omit');

/**
 * POST /voice/clone over real HTTP (#118): WebApiKeyGuard, then
 * AccountTokenGuard, then the controller and VoiceService with an in-memory
 * store. Only the Cognito signature check is faked (CognitoIdTokenVerifier
 * has its own tests) and storage, which is never reached over the network.
 *
 * Vitest compiles with esbuild, which does not emit decorator metadata, so
 * the constructor types Nest would read from it are declared here.
 */
Reflect.defineMetadata(
  'design:paramtypes',
  [VoiceService, ErrorHandlerService, StorageService, CreditsService, AdminAccessService],
  VoiceController
);
Reflect.defineMetadata(
  'design:paramtypes',
  [WebSessionService],
  WebApiKeyGuard
);

describe('POST /voice/clone with an account token (HTTP, #118)', () => {
  let app: INestApplication;
  let baseUrl: string;
  let store: InMemoryJobStore;
  let sessions: WebSessionService;
  let verifier: AccountTokenVerifier & { verify: ReturnType<typeof vi.fn> };

  beforeAll(async () => {
    vi.stubEnv('WEB_SESSION_SIGNING_KEY', 'w'.repeat(64));
    vi.stubEnv('TURNSTILE_SECRET_KEY', '');
    vi.stubEnv('WEB_SESSION_REQUIRE_TURNSTILE', '');
    vi.stubEnv('WEB_SESSION_MAX_ACTIVE_JOBS', '10');
    vi.stubEnv('WEB_SESSION_MAX_CLONES_PER_HOUR', '100');
    vi.stubEnv('VOICE_CONSENT_IP_SALT', 'test-consent-salt');
    vi.stubEnv('ECHOFORGE_API_KEYS', API_KEY);

    store = new InMemoryJobStore();
    const database = new DatabaseService(store);
    const metrics = new MetricsService(database);
    const storage = {
      getObjectMetadata: vi.fn(async () => ({
        size: 1024,
        contentType: 'audio/wav',
      })),
    } as unknown as StorageService;
    sessions = new WebSessionService(database);
    verifier = {
      enabled: true,
      verify: vi.fn(async (token: string) =>
        token === VALID_ID_TOKEN
          ? CLAIMS
          : token === ADMIN_ID_TOKEN
            ? ADMIN_CLAIMS
            : null
      ),
    };

    @Module({
      controllers: [VoiceController],
      providers: [
        { provide: WebSessionService, useValue: sessions },
        { provide: ACCOUNT_TOKEN_VERIFIER, useValue: verifier },
        {
          provide: VoiceService,
          useValue: new VoiceService(
            storage,
            database,
            metrics,
            new JobQueueService(new InMemoryCloneJobQueue(), store)
          ),
        },
        {
          provide: ErrorHandlerService,
          useValue: new ErrorHandlerService(database, metrics),
        },
        { provide: StorageService, useValue: storage },
        {
          provide: CreditsService,
          useValue: new CreditsService(database, sessions),
        },
        { provide: AdminAccessService, useValue: new AdminAccessService(database) },
      ],
    })
    class CloneRouteModule {}

    app = await NestFactory.create(CloneRouteModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await app?.close();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    verifier.verify.mockClear();
  });

  let sessionCount = 0;

  async function clone(
    accountToken?: string,
    voiceConsent: unknown = CONSENT,
    forwardedFor = '203.0.113.9',
  ) {
    // A fresh address per session keeps the per-IP session limit out of the way.
    sessionCount += 1;
    const { token } = await sessions.createSession(undefined, `10.0.1.${sessionCount}`);
    const sid = sessions.verifyToken(token)?.sid;
    const response = await fetch(`${baseUrl}/voice/clone`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        // The client IP only when TRUST_PROXY_HOPS trusts the proxy.
        'X-Forwarded-For': forwardedFor,
        ...(accountToken === undefined
          ? {}
          : { 'X-Account-Token': accountToken }),
      },
      body: JSON.stringify({
        voiceSampleFile: `uploads/${sid}/1234567890-audio.wav`,
        transcription: 'Hello, this is a test.',
        // OMIT leaves the field out (undefined would pick the default).
        ...(voiceConsent === OMIT ? {} : { voiceConsent }),
      }),
    });
    return {
      sid,
      response,
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  it('refuses a web-session clone with an invalid X-Account-Token with 401', async () => {
    const before = (await store.list()).length;
    const { response, body } = await clone('header.payload.forged');

    expect(response.status).toBe(401);
    expect(body).toMatchObject({ code: ACCOUNT_TOKEN_INVALID_CODE });
    expect(verifier.verify).toHaveBeenCalledWith('header.payload.forged');
    // No job was created, so the web app can refresh the login and retry.
    expect((await store.list()).length).toBe(before);
  });

  it('records the owner on a web-session clone with a valid X-Account-Token', async () => {
    const { response, body } = await clone(VALID_ID_TOKEN);

    expect(response.status).toBe(202);
    const job = await store.get(String(body['jobId']));
    expect(job?.ownerSub).toBe('sub-ada');
    expect(job?.webSessionId).toMatch(/^[a-f0-9]{32}$/);
  });

  it('keeps a web-session clone without the header anonymous', async () => {
    const { response, body } = await clone();

    expect(response.status).toBe(202);
    expect((await store.get(String(body['jobId'])))?.ownerSub).toBeUndefined();
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  it('refuses a clone without a web session or API key before reading the account token', async () => {
    const response = await fetch(`${baseUrl}/voice/clone`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Account-Token': VALID_ID_TOKEN,
      },
      body: JSON.stringify({
        voiceSampleFile: 'uploads/x/1-a.wav',
        transcription: 'hi',
      }),
    });

    expect(response.status).toBe(401);
    expect(verifier.verify).not.toHaveBeenCalled();
  });

  describe('voice consent (#119)', () => {
    it.each([
      ['missing', OMIT, VOICE_CONSENT_REQUIRED_CODE],
      [
        'not accepted',
        { accepted: false, version: VOICE_CONSENT_VERSION },
        VOICE_CONSENT_REQUIRED_CODE,
      ],
      [
        'with an old version',
        { accepted: true, version: 'consent-v0' },
        VOICE_CONSENT_OUTDATED_CODE,
      ],
      // Malformed shapes get the consent codes too, not the pipe's generic 400.
      [
        'with accepted as a string',
        { accepted: 'true', version: VOICE_CONSENT_VERSION },
        VOICE_CONSENT_REQUIRED_CODE,
      ],
      ['as a bare true', true, VOICE_CONSENT_REQUIRED_CODE],
      ['as null', null, VOICE_CONSENT_REQUIRED_CODE],
      ['as a string', 'yes', VOICE_CONSENT_REQUIRED_CODE],
      ['without a version', { accepted: true }, VOICE_CONSENT_OUTDATED_CODE],
      ['with a numeric version', { accepted: true, version: 1 }, VOICE_CONSENT_OUTDATED_CODE],
      [
        'with an overlong version',
        { accepted: true, version: 'v'.repeat(500) },
        VOICE_CONSENT_OUTDATED_CODE,
      ],
    ])('refuses an anonymous clone with consent %s with 400', async (_label, consent, code) => {
      const before = (await store.list()).length;
      const { response, body } = await clone(undefined, consent);

      expect(response.status).toBe(400);
      expect(body).toMatchObject({ code, currentVersion: VOICE_CONSENT_VERSION });
      expect((await store.list()).length).toBe(before);
    });

    it('refuses a signed-in clone without consent or with an old version', async () => {
      const missing = await clone(VALID_ID_TOKEN, OMIT);
      expect(missing.response.status).toBe(400);
      expect(missing.body).toMatchObject({ code: VOICE_CONSENT_REQUIRED_CODE });

      const outdated = await clone(VALID_ID_TOKEN, {
        accepted: true,
        version: 'consent-v0',
      });
      expect(outdated.response.status).toBe(400);
      expect(outdated.body).toMatchObject({ code: VOICE_CONSENT_OUTDATED_CODE });
    });

    it('stores the record on an anonymous clone, with the client IP only as a salted hash', async () => {
      const { response, body, sid } = await clone(undefined, CONSENT, '203.0.113.9');

      expect(response.status).toBe(202);
      const job = await store.get(String(body['jobId']));
      expect(job?.voiceConsent).toEqual({
        version: VOICE_CONSENT_VERSION,
        acceptedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        webSessionId: sid,
        // The same client IP the web-session limits use: left of the trusted hop.
        ipHash: hashClientIp('203.0.113.9', 'test-consent-salt'),
      });
      expect(job?.voiceConsent?.ipHash).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(job)).not.toContain('203.0.113.9');
      expect(job?.voiceConsentExempt).toBeUndefined();
    });

    it('records the signed-in user who accepted it', async () => {
      const { response, body } = await clone(VALID_ID_TOKEN);

      expect(response.status).toBe(202);
      const job = await store.get(String(body['jobId']));
      expect(job?.voiceConsent).toMatchObject({
        version: VOICE_CONSENT_VERSION,
        ownerSub: 'sub-ada',
      });
    });

    it('accepts an admin clone without consent and marks it exempt', async () => {
      const { response, body } = await clone(ADMIN_ID_TOKEN, OMIT);

      expect(response.status).toBe(202);
      const job = await store.get(String(body['jobId']));
      expect(job?.ownerSub).toBe('sub-root');
      expect(job?.voiceConsent).toBeUndefined();
      expect(job?.voiceConsentExempt).toBe('admin');
    });

    it.each([
      ['a string accepted', { accepted: 'true', version: 'x' }],
      ['a bare true', true],
      ['null', null],
      ['a numeric version', { accepted: true, version: 1 }],
    ])('accepts an admin clone whose voiceConsent is %s and marks it exempt', async (_l, junk) => {
      const { response, body } = await clone(ADMIN_ID_TOKEN, junk);

      expect(response.status).toBe(202);
      const job = await store.get(String(body['jobId']));
      expect(job?.voiceConsent).toBeUndefined();
      expect(job?.voiceConsentExempt).toBe('admin');
    });

    it.each([
      ['a string accepted', { accepted: 'true', version: 'x' }],
      ['a bare true', true],
      ['null', null],
      ['an old version', { accepted: true, version: 'consent-v0' }],
    ])('accepts an API-key clone whose voiceConsent is %s and marks it exempt', async (_l, junk) => {
      const response = await fetch(`${baseUrl}/voice/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
        body: JSON.stringify({
          voiceSampleFile: 'uploads/1234567890-audio.wav',
          transcription: 'Hello, this is a test.',
          voiceConsent: junk,
        }),
      });
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(202);
      const job = await store.get(String(body['jobId']));
      expect(job?.voiceConsent).toBeUndefined();
      expect(job?.voiceConsentExempt).toBe('api-key');
    });

    it('accepts an API-key clone without consent and marks it exempt', async () => {
      const response = await fetch(`${baseUrl}/voice/clone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
        body: JSON.stringify({
          voiceSampleFile: 'uploads/1234567890-audio.wav',
          transcription: 'Hello, this is a test.',
        }),
      });
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(202);
      const job = await store.get(String(body['jobId']));
      expect(job?.voiceConsent).toBeUndefined();
      expect(job?.voiceConsentExempt).toBe('api-key');
    });
  });
});
