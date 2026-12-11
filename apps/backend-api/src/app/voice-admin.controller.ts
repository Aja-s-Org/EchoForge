import {
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Query,
  UseGuards,
} from '@nestjs/common';
import { VoiceService } from '../services/voice.service.js';
import { MetricsService } from '../services/metrics.service.js';
import { DatabaseService } from '../services/database.service.js';
import { RequireRoles, RequirePermissions, RolesGuard } from '../auth/roles.guard.js';

export interface MetricsResponse {
  status: 'success';
  metrics: any;
  timestamp: Date;
}

export interface JobsListResponse {
  status: 'success';
  jobs: any[];
  total: number;
  page: number;
  limit: number;
  timestamp: Date;
}

@Controller('voice/admin')
@UseGuards(RolesGuard)
export class VoiceAdminController {
  constructor(
    private readonly voiceService: VoiceService,
    private readonly metricsService: MetricsService,
    private readonly databaseService: DatabaseService,
  ) {}

  @Get('metrics')
  @HttpCode(200)
  @RequireRoles('service', 'admin')
  @RequirePermissions('voice.monitor')
  async getMetrics(): Promise<MetricsResponse> {
    try {
      const metrics = await this.voiceService.getMetrics();
      
      return {
        status: 'success',
        metrics,
        timestamp: new Date(),
      };
    } catch (error) {
      throw new HttpException(
        {
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to get metrics',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('performance')
  @HttpCode(200)
  @RequireRoles('service', 'admin')
  @RequirePermissions('voice.monitor')
  async getPerformanceStats(): Promise<MetricsResponse> {
    try {
      const stats = await this.voiceService.getPerformanceStats();
      
      return {
        status: 'success',
        metrics: stats,
        timestamp: new Date(),
      };
    } catch (error) {
      throw new HttpException(
        {
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to get performance stats',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('queue-stats')
  @HttpCode(200)
  @RequireRoles('service', 'admin')
  @RequirePermissions('voice.monitor')
  async getQueueStats(): Promise<MetricsResponse> {
    try {
      const stats = await this.voiceService.getQueueStats();
      
      return {
        status: 'success',
        metrics: stats,
        timestamp: new Date(),
      };
    } catch (error) {
      throw new HttpException(
        {
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to get queue stats',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('alerts')
  @HttpCode(200)
  @RequireRoles('service', 'admin')
  @RequirePermissions('voice.monitor')
  async getAlerts(): Promise<MetricsResponse> {
    try {
      const alerts = await this.metricsService.getAlertConditions();
      
      return {
        status: 'success',
        metrics: {
          alerts,
          timestamp: new Date(),
        },
        timestamp: new Date(),
      };
    } catch (error) {
      throw new HttpException(
        {
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to get alerts',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  @Get('jobs')
  @HttpCode(200)
  // Raw jobs, with their text: service keys only, never admin accounts (#117).
  @RequireRoles('service')
  @RequirePermissions('voice.list')
  async listJobs(
    @Query('status') status?: string,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
  ): Promise<JobsListResponse> {
    try {
      const pageNum = parseInt(page, 10) || 1;
      const limitNum = parseInt(limit, 10) || 20;
      const offset = (pageNum - 1) * limitNum;
      
      const options: any = {
        limit: limitNum,
        offset,
      };
      
      if (status) {
        options.status = status as any;
      }
      
      if (fromDate) {
        options.fromDate = new Date(fromDate);
      }
      
      if (toDate) {
        options.toDate = new Date(toDate);
      }
      
      const jobs = await this.databaseService.listJobs(options);
      const totalJobs = (await this.databaseService.listJobs()).length;
      
      return {
        status: 'success',
        jobs,
        total: totalJobs,
        page: pageNum,
        limit: limitNum,
        timestamp: new Date(),
      };
    } catch (error) {
      throw new HttpException(
        {
          status: 'error',
          message: error instanceof Error ? error.message : 'Failed to list jobs',
        },
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
