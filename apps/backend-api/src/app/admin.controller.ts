import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { RequireRoles, RolesGuard } from '../auth/roles.guard.js';
import { ADMIN_ROLE } from '../auth/admin-role.js';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe.js';
import {
  AdminClone,
  AdminCredits,
  AdminService,
  AdminUsageReport,
  AdminUserDetail,
} from '../admin/admin.service.js';
import type { AdminUserRecord } from '../admin/admin-users.service.js';
import {
  AdminCloneParamsDto,
  AdminCloneParamsSchema,
  AdminClonesQueryDto,
  AdminClonesQuerySchema,
  AdminGrantCreditsDto,
  AdminGrantCreditsSchema,
  AdminUsageQueryDto,
  AdminUsageQuerySchema,
  AdminUserParamsDto,
  AdminUserParamsSchema,
  AdminUserSearchDto,
  AdminUserSearchSchema,
} from './dto/admin.schemas.js';

/**
 * The admin tools (#117), for members of the Cognito `admin` group only.
 * AdminAuthMiddleware verifies the ID token on every `/voice/admin/*`
 * request, and RolesGuard refuses anyone without the `admin` role with 403.
 * Service API keys keep the system endpoints in VoiceAdminController but
 * cannot manage accounts.
 */
@Controller('voice/admin')
@UseGuards(RolesGuard)
@RequireRoles(ADMIN_ROLE)
export class AdminController {
  constructor(private readonly admin: AdminService) {}

  @Get('users')
  @HttpCode(200)
  async searchUsers(
    @Query(new ZodValidationPipe(AdminUserSearchSchema)) query: AdminUserSearchDto
  ): Promise<{ users: AdminUserRecord[] }> {
    return { users: await this.admin.searchUsers(query.email) };
  }

  @Get('users/:sub')
  @HttpCode(200)
  getUser(
    @Param(new ZodValidationPipe(AdminUserParamsSchema)) params: AdminUserParamsDto
  ): Promise<AdminUserDetail> {
    return this.admin.getUser(params.sub);
  }

  @Post('users/:sub/disable')
  @HttpCode(200)
  disableUser(
    @Param(new ZodValidationPipe(AdminUserParamsSchema)) params: AdminUserParamsDto,
    @Req() req: AuthenticatedRequest
  ): Promise<{ user: AdminUserRecord; cancelledClones: number }> {
    return this.admin.disableUser(params.sub, req.user?.account?.sub);
  }

  @Post('users/:sub/enable')
  @HttpCode(200)
  enableUser(
    @Param(new ZodValidationPipe(AdminUserParamsSchema)) params: AdminUserParamsDto,
    @Req() req: AuthenticatedRequest
  ): Promise<{ user: AdminUserRecord }> {
    return this.admin.enableUser(params.sub, req.user?.account?.sub);
  }

  @Post('users/:sub/credits')
  @HttpCode(200)
  grantCredits(
    @Param(new ZodValidationPipe(AdminUserParamsSchema)) params: AdminUserParamsDto,
    @Body(new ZodValidationPipe(AdminGrantCreditsSchema)) body: AdminGrantCreditsDto,
    @Req() req: AuthenticatedRequest
  ): Promise<AdminCredits> {
    return this.admin.grantCredits(
      params.sub,
      body.minutes * 60,
      body.note,
      req.user?.id ?? 'unknown'
    );
  }

  @Get('usage')
  @HttpCode(200)
  usage(
    @Query(new ZodValidationPipe(AdminUsageQuerySchema)) query: AdminUsageQueryDto
  ): Promise<AdminUsageReport> {
    return this.admin.usage(query.days);
  }

  @Get('clones')
  @HttpCode(200)
  async recentClones(
    @Query(new ZodValidationPipe(AdminClonesQuerySchema)) query: AdminClonesQueryDto
  ): Promise<{ clones: AdminClone[] }> {
    return { clones: await this.admin.recentClones(query.limit) };
  }

  @Get('clones/:jobId')
  @HttpCode(200)
  clone(
    @Param(new ZodValidationPipe(AdminCloneParamsSchema)) params: AdminCloneParamsDto
  ): Promise<AdminClone> {
    return this.admin.clone(params.jobId);
  }
}
