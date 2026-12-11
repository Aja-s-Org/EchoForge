import {
  Controller,
  Post,
  Get,
  Body,
  BadRequestException,
  Param,
  HttpCode,
  HttpException,
  HttpStatus,
  PayloadTooLargeException,
  UsePipes,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { WebApiKeyGuard } from '../auth/web-api-key.guard.js';
import { AccountTokenGuard } from '../auth/account-token.guard.js';
import { AdminAccessService } from '../auth/admin-access.service.js';
import { ErrorHandlerService } from '../services/error-handler.service.js';
import { StorageService } from '../services/storage.service.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { clientIpFromRequest } from '../config/trust-proxy.config.js';
import {
  buildVoiceConsentRecord,
  VOICE_CONSENT_VERSION,
  VoiceConsentRecord,
  voiceConsentProblem,
} from '../config/voice-consent.js';

interface MulterFile {
  fieldname: string;
  originalname: string;
  mimetype: string;
  size: number;
  buffer?: Buffer;
  destination?: string;
  filename?: string;
  path?: string;
}
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import {
  ALLOWED_AUDIO_CONTENT_TYPES,
  CLONE_WITH_UPLOAD_MAX_BYTES,
} from '../config/voice-constants.js';
import {
  VoiceService,
  CloneVoiceRequest,
  CloneVoiceResponse,
  JobStatusResponse,
  ResultDownload,
  ResultPlaybackLink,
} from '../services/voice.service.js';
import { CreditsService } from '../credits/credits.service.js';
import { CreditSummary } from '../credits/credit-policy.js';
import {
  CloneVoiceSchema,
  CloneVoiceDto,
  JobStatusSchema,
  JobStatusDto,
  DownloadResultSchema,
  DownloadResultDto,
  UploadAndCloneSchema,
  UploadAndCloneDto,
} from './dto/voice-cloning.schemas.js';
@Controller('voice')
export class VoiceController {
  constructor(
    private readonly voiceService: VoiceService,
    private readonly errorHandler: ErrorHandlerService,
    private readonly storageService: StorageService,
    private readonly credits: CreditsService,
    private readonly adminAccess: AdminAccessService,
  ) {}

  @Post('clone')
  @HttpCode(202)
  // Guards run in order: the web session or API key first, then the optional
  // X-Account-Token that records the logged-in owner (#118).
  @UseGuards(WebApiKeyGuard, AccountTokenGuard)
  @UsePipes(new ZodValidationPipe(CloneVoiceSchema))
  async cloneVoice(
    @Body() body: CloneVoiceDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<CloneVoiceResponse> {
    try {
      const request: CloneVoiceRequest = {
        voiceSampleFile: body.voiceSampleFile,
        transcription: body.transcription,
        sampleTranscript: body.sampleTranscript,
        language: body.language,
        speed: body.speed,
        expressiveness: body.expressiveness,
        pacing: body.pacing,
        ...(body.sampleCleanup === 'denoise'
          ? {
              sampleCleanup: body.sampleCleanup,
              sampleDurationSeconds: body.sampleDurationSeconds,
            }
          : {}),
      };

      // Get client IP for rate limiting
      const clientIp = clientIpFromRequest(req);

      const sessionId = req.user?.webSessionId;
      const ownerSub = req.user?.account?.sub;
      // API-key (service) clients are exempt from the voice-consent
      // attestation (#119): whoever holds the key is responsible.
      if (!sessionId) {
        return await this.voiceService.cloneVoice(request, clientIp, undefined, undefined, {
          voiceConsentExempt: 'api-key',
        });
      }
      // Admins (#117) clone without credit or per-tab limits, and without
      // the attestation (#119), unless their account was disabled since the
      // ID token was issued.
      if (ownerSub && (await this.adminAccess.isActiveAdmin(req.user?.account))) {
        return await this.voiceService.cloneVoice(request, clientIp, sessionId, ownerSub, {
          admin: true,
          voiceConsentExempt: 'admin',
        });
      }
      const voiceConsent = this.acceptedVoiceConsent(body, {
        webSessionId: sessionId,
        ...(ownerSub ? { ownerSub } : {}),
        ...(clientIp ? { clientIp } : {}),
      });
      return await this.voiceService.cloneVoice(request, clientIp, sessionId, ownerSub, {
        voiceConsent,
      });
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      // Use error handler service for consistent error handling
      throw this.errorHandler.createHttpException(error, {
        endpoint: 'clone',
        clientIp: clientIpFromRequest(req),
        // Log only non-sensitive metadata. Transcripts are user text and must
        // not be copied into error logs.
        requestBody: {
          voiceSampleFile: body.voiceSampleFile,
          language: body.language,
          speed: body.speed,
          expressiveness: body.expressiveness,
          pacing: body.pacing,
        },
      });
    }
  }

  /**
   * Checks the voice-consent attestation of a web clone (#119) and builds the
   * record stored on the job. A missing or unticked attestation is a 400
   * `VoiceConsentRequired`; an old version is a 400 `VoiceConsentOutdated`,
   * which tells the web app to reload for the current wording.
   */
  private acceptedVoiceConsent(
    body: CloneVoiceDto,
    who: { webSessionId: string; ownerSub?: string; clientIp?: string },
  ): VoiceConsentRecord {
    const problem = voiceConsentProblem(body.voiceConsent);
    if (problem) {
      throw new BadRequestException({
        statusCode: HttpStatus.BAD_REQUEST,
        code: problem.code,
        message: problem.message,
        currentVersion: VOICE_CONSENT_VERSION,
      });
    }
    return buildVoiceConsentRecord({ version: VOICE_CONSENT_VERSION, ...who });
  }

  /**
   * The signed-in user's balance, or an anonymous visitor's (#115). API-key
   * clients have no credits and get `{ scope: 'service', unlimited: true }`.
   */
  @Get('credits')
  @HttpCode(200)
  @UseGuards(WebApiKeyGuard, AccountTokenGuard)
  async getCredits(@Req() req: AuthenticatedRequest): Promise<CreditSummary> {
    const webSessionId = req.user?.webSessionId;
    const ownerSub = req.user?.account?.sub;
    const clientIp = clientIpFromRequest(req);
    return this.credits.summary({
      ...(webSessionId ? { webSessionId } : {}),
      ...(ownerSub ? { ownerSub } : {}),
      ...(clientIp ? { clientIp } : {}),
      ...(ownerSub && (await this.adminAccess.isActiveAdmin(req.user?.account))
        ? { admin: true }
        : {}),
    });
  }

  @Get('jobs/:jobId')
  @HttpCode(200)
  // The optional X-Account-Token decides whether the result may be
  // downloaded or only played (#115).
  @UseGuards(WebApiKeyGuard, AccountTokenGuard)
  @UsePipes(new ZodValidationPipe(JobStatusSchema))
  async getJobStatus(
    @Param() params: JobStatusDto,
    @Req() req?: AuthenticatedRequest,
  ): Promise<JobStatusResponse> {
    try {
      const sessionId = req?.user?.webSessionId;
      const ownerSub = req?.user?.account?.sub;
      if (!sessionId) return await this.voiceService.getJobStatus(params.jobId);
      return ownerSub
        ? await this.voiceService.getJobStatus(params.jobId, sessionId, ownerSub)
        : await this.voiceService.getJobStatus(params.jobId, sessionId);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      // Use error handler service for consistent error handling
      throw this.errorHandler.createHttpException(error, {
        endpoint: 'getJobStatus',
        jobId: params.jobId,
      });
    }
  }

  /** Listen-only link (`Content-Disposition: inline`), for any reader (#115). */
  @Get('results/:jobId/playback')
  @HttpCode(200)
  @UseGuards(WebApiKeyGuard)
  @UsePipes(new ZodValidationPipe(DownloadResultSchema))
  async playResult(
    @Param() params: DownloadResultDto,
    @Req() req?: AuthenticatedRequest,
  ): Promise<ResultPlaybackLink> {
    try {
      const sessionId = req?.user?.webSessionId;
      return sessionId
        ? await this.voiceService.getResultPlayback(params.jobId, sessionId)
        : await this.voiceService.getResultPlayback(params.jobId);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw this.errorHandler.createHttpException(error, {
        endpoint: 'playResult',
        jobId: params.jobId,
      });
    }
  }

  /**
   * Listen-only link to an enhancement job's original recording, for the
   * before/after player (#162); the same access rule as the result's
   * playback link above.
   */
  @Get('results/:jobId/original/playback')
  @HttpCode(200)
  @UseGuards(WebApiKeyGuard)
  @UsePipes(new ZodValidationPipe(DownloadResultSchema))
  async playOriginal(
    @Param() params: DownloadResultDto,
    @Req() req?: AuthenticatedRequest,
  ): Promise<ResultPlaybackLink> {
    try {
      const sessionId = req?.user?.webSessionId;
      return sessionId
        ? await this.voiceService.getOriginalPlayback(params.jobId, sessionId)
        : await this.voiceService.getOriginalPlayback(params.jobId);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw this.errorHandler.createHttpException(error, {
        endpoint: 'playOriginal',
        jobId: params.jobId,
      });
    }
  }

  @Get('results/:jobId')
  @HttpCode(200)
  // Anonymous visitors are refused with 403 SignUpToDownload (#115).
  @UseGuards(WebApiKeyGuard, AccountTokenGuard)
  @UsePipes(new ZodValidationPipe(DownloadResultSchema))
  async downloadResult(
    @Param() params: DownloadResultDto,
    @Req() req?: AuthenticatedRequest,
  ): Promise<ResultDownload> {
    try {
      const sessionId = req?.user?.webSessionId;
      const ownerSub = req?.user?.account?.sub;
      if (!sessionId) return await this.voiceService.getResultDownload(params.jobId);
      return ownerSub
        ? await this.voiceService.getResultDownload(params.jobId, sessionId, ownerSub)
        : await this.voiceService.getResultDownload(params.jobId, sessionId);
    } catch (error) {
      // Explicit HTTP errors (e.g. a transient signing 503) already have the
      // right status; the generic handler would misclassify them.
      if (error instanceof HttpException) {
        throw error;
      }

      // Use error handler service for consistent error handling
      throw this.errorHandler.createHttpException(error, {
        endpoint: 'downloadResult',
        jobId: params.jobId,
      });
    }
  }

  @Post('clone-with-upload')
  @HttpCode(202)
  // Multer rejects larger uploads before buffering them all in memory.
  @UseInterceptors(FileInterceptor('voiceSample', { limits: { fileSize: CLONE_WITH_UPLOAD_MAX_BYTES, files: 1 } }))
  async cloneWithUpload(
    @UploadedFile() file: MulterFile,
    @Body(new ZodValidationPipe(UploadAndCloneSchema)) body: UploadAndCloneDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<CloneVoiceResponse> {
    try {
      // Validate the uploaded file
      if (!file || !file.buffer) {
        throw this.errorHandler.createHttpException(
          new Error('Voice sample file is required'),
          { endpoint: 'cloneWithUpload', validation: 'missing_file' }
        );
      }

      // Validate file type against the same list used by request-upload.
      const allowedMimeTypes: readonly string[] = ALLOWED_AUDIO_CONTENT_TYPES;
      if (!allowedMimeTypes.includes(file.mimetype)) {
        throw this.errorHandler.createHttpException(
          new Error(`Invalid file type. Allowed types: ${allowedMimeTypes.join(', ')}`),
          {
            endpoint: 'cloneWithUpload',
            validation: 'invalid_file_type',
            fileMimeType: file.mimetype,
            allowedTypes: allowedMimeTypes,
          }
        );
      }

      // The convenience route stays small; presigned uploads allow up to the
      // shared VOICE_SAMPLE_MAX_BYTES limit.
      const maxSize = CLONE_WITH_UPLOAD_MAX_BYTES;
      if (file.size > maxSize) {
        // Multer's fileSize limit normally rejects these first, with the same status.
        throw new PayloadTooLargeException(`File too large. Maximum size is ${maxSize / (1024 * 1024)}MB`);
      }

      // Generate a unique filename
      const timestamp = Date.now();
      const sanitizedName = file.originalname
        .replace(/[^a-zA-Z0-9._ -]/g, '-')
        .replace(/[- ]+/g, '-')
        .slice(0, 100);
      const storedFileName = `uploads/${timestamp}-${sanitizedName}`;
      await this.storageService.uploadFile(storedFileName, file.buffer, file.mimetype);

      const request: CloneVoiceRequest = {
        voiceSampleFile: storedFileName,
        transcription: body.transcription,
        sampleTranscript: body.sampleTranscript,
        language: body.language,
        speed: body.speed,
        expressiveness: body.expressiveness,
        pacing: body.pacing,
        ...(body.sampleCleanup === 'denoise'
          ? {
              sampleCleanup: body.sampleCleanup,
              sampleDurationSeconds: body.sampleDurationSeconds,
            }
          : {}),
      };

      // Get client IP for rate limiting
      const clientIp = clientIpFromRequest(req);

      // API key only, so exempt from the voice-consent attestation (#119).
      return await this.voiceService.cloneVoice(request, clientIp, undefined, undefined, {
        voiceConsentExempt: 'api-key',
      });
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      
      // Use error handler service for consistent error handling
      throw this.errorHandler.createHttpException(error, {
        endpoint: 'cloneWithUpload',
        clientIp: clientIpFromRequest(req),
        fileInfo: file ? {
          originalName: file.originalname,
          mimeType: file.mimetype,
          size: file.size,
        } : undefined,
      });
    }
  }
}
