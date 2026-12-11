import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { WebApiKeyGuard } from '../auth/web-api-key.guard.js';
import { AccountTokenGuard } from '../auth/account-token.guard.js';
import { AdminAccessService } from '../auth/admin-access.service.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { clientIpFromRequest } from '../config/trust-proxy.config.js';
import { EnhanceEstimate, estimateEnhancement } from '../config/enhance-estimate.js';
import { ErrorHandlerService } from '../services/error-handler.service.js';
import { EnhanceVoiceResponse, VoiceService } from '../services/voice.service.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import { EnhanceSampleRate } from '../config/voice-constants.js';
import {
  EnhanceEstimateDto,
  EnhanceEstimateSchema,
  EnhanceVoiceDto,
  EnhanceVoiceSchema,
} from './dto/voice-enhance.schemas.js';

/**
 * Standalone voice enhancement (#162). The recording is uploaded with
 * POST /voice/request-upload, as a clone's sample is; the job is then read
 * with GET /voice/jobs/:jobId and its result fetched with the same results
 * endpoints as a clone.
 */
@Controller('voice/enhance')
export class EnhanceController {
  constructor(
    private readonly voiceService: VoiceService,
    private readonly errorHandler: ErrorHandlerService,
    private readonly adminAccess: AdminAccessService,
  ) {}

  /**
   * What an enhancement of a recording this long would take and cost, for
   * the web app to show before submitting. Free, and reads no state.
   */
  @Get('estimate')
  @HttpCode(200)
  @UseGuards(WebApiKeyGuard)
  estimate(
    @Query(new ZodValidationPipe(EnhanceEstimateSchema)) query: EnhanceEstimateDto,
  ): EnhanceEstimate {
    return estimateEnhancement(query.mode, query.durationSeconds);
  }

  @Post()
  @HttpCode(202)
  // The web session or API key first, then the optional X-Account-Token (#118).
  @UseGuards(WebApiKeyGuard, AccountTokenGuard)
  async enhance(
    @Body(new ZodValidationPipe(EnhanceVoiceSchema)) body: EnhanceVoiceDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<EnhanceVoiceResponse> {
    const clientIp = clientIpFromRequest(req);
    try {
      const request = {
        audioFile: body.audioFile,
        mode: body.mode,
        durationSeconds: body.durationSeconds,
        // The schema allows only ENHANCE_SAMPLE_RATES.
        sampleRate: body.sampleRate as EnhanceSampleRate,
        outputFormat: body.outputFormat,
      };
      const sessionId = req.user?.webSessionId;
      const ownerSub = req.user?.account?.sub;
      if (!sessionId) {
        return await this.voiceService.enhanceVoice(request, clientIp);
      }
      // Admins (#117) have no credit or per-tab limits, unless their account
      // was disabled since the ID token was issued.
      const admin = Boolean(
        ownerSub && (await this.adminAccess.isActiveAdmin(req.user?.account)),
      );
      return await this.voiceService.enhanceVoice(request, clientIp, sessionId, ownerSub, {
        admin,
      });
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw this.errorHandler.createHttpException(error, {
        endpoint: 'enhance',
        clientIp,
        requestBody: {
          audioFile: body.audioFile,
          mode: body.mode,
          durationSeconds: body.durationSeconds,
        },
      });
    }
  }
}
