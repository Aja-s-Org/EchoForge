import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { AccountGuard } from '../auth/account.guard.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import { HistoryPage, HistoryService } from '../services/history.service.js';
import { ClaimResponse, CreditsService } from '../credits/credits.service.js';
import {
  ClaimSessionDto,
  ClaimSessionSchema,
  HistoryEntryParamsDto,
  HistoryEntryParamsSchema,
  HistoryQueryDto,
  HistoryQuerySchema,
} from './dto/history.schemas.js';

/**
 * A logged-in user's clone history (#118): `Authorization: Bearer <Cognito
 * ID token>`. Only the caller's own jobs are listed or deleted; anyone else's
 * job ID answers 404, exactly like an unknown one.
 */
@Controller('voice/history')
@UseGuards(AccountGuard)
export class HistoryController {
  constructor(
    private readonly history: HistoryService,
    private readonly credits: CreditsService,
  ) {}

  @Get()
  @HttpCode(200)
  async list(
    @Query(new ZodValidationPipe(HistoryQuerySchema)) query: HistoryQueryDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<HistoryPage> {
    return this.history.list(ownerOf(req), {
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  /**
   * After sign-up or log-in (#115): the web app sends the tab's web-session
   * token, and that session's clones join this account's history with
   * downloads unlocked. The minutes the session used count against today.
   */
  @Post('claim')
  @HttpCode(200)
  async claim(
    @Body(new ZodValidationPipe(ClaimSessionSchema)) body: ClaimSessionDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<ClaimResponse> {
    return this.credits.claim(ownerOf(req), body.webSessionToken);
  }

  @Delete(':jobId')
  @HttpCode(204)
  async remove(
    @Param(new ZodValidationPipe(HistoryEntryParamsSchema))
    params: HistoryEntryParamsDto,
    @Req() req: AuthenticatedRequest,
  ): Promise<void> {
    await this.history.delete(ownerOf(req), params.jobId);
  }
}

function ownerOf(req: AuthenticatedRequest): string {
  const sub = req.user?.account?.sub;
  // AccountGuard always sets it; refuse rather than query an empty owner.
  if (!sub) throw new UnauthorizedException('Log in to continue');
  return sub;
}
