import {
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Body,
  UseGuards,
} from '@nestjs/common';
import { InternalAuthGuard } from '../auth/internal-auth.guard';
import { jobEventValidationErrors, JobEvent, validateJobEvent } from '../jobs/job-event';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import { JobEventsService } from '../jobs/job-events.service';
import { JobSweepService, SweepSummary } from '../jobs/job-sweep.service';

interface PushEnvelope {
  message?: { data?: string };
}

@Controller('internal')
@UseGuards(InternalAuthGuard)
export class InternalController {
  private readonly logger = new Logger(InternalController.name);

  constructor(
    private readonly dispatcher: JobDispatcherService,
    private readonly events: JobEventsService,
    private readonly sweep: JobSweepService
  ) {}

  /** Pub/Sub push endpoint for the `clone-jobs` topic. */
  @Post('clone-jobs')
  @HttpCode(HttpStatus.OK)
  async dispatch(@Body() body: PushEnvelope): Promise<{ accepted: boolean }> {
    const payload = decodePushData(body);
    const jobId = payload?.['jobId'];
    if (typeof jobId !== 'string' || !/^[a-f0-9]{32}$/.test(jobId)) {
      this.logger.warn('Ignoring clone-jobs push with an invalid jobId');
      return { accepted: false };
    }

    const result = await this.dispatcher.dispatch(jobId);
    if (result === 'at-cap') {
      // 429 makes Pub/Sub redeliver with backoff instead of dead-lettering.
      throw new HttpException('Voice job concurrency cap reached', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (result === 'launch-failed') {
      throw new HttpException('Could not launch voice job', HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (result === 'not-found') {
      this.logger.warn(`Ignoring clone-jobs push for unknown job ${jobId}`);
    }
    return { accepted: result === 'dispatched' };
  }

  /** Pub/Sub push endpoint for the ordered `job-events` topic. */
  @Post('job-events')
  @HttpCode(HttpStatus.OK)
  async applyEvent(@Body() body: PushEnvelope): Promise<{ accepted: boolean }> {
    const payload = decodePushData(body);
    const errors = jobEventValidationErrors(payload);
    if (!validateJobEvent(payload)) {
      this.logger.warn(`Ignoring invalid job event: ${errors.join('; ')}`);
      return { accepted: false };
    }

    const result = await this.events.handle(payload as JobEvent);
    return { accepted: result.outcome === 'applied' };
  }

  /** Cloud Scheduler endpoint for expired leases, stale heartbeats and slots. */
  @Post('sweep')
  @HttpCode(HttpStatus.OK)
  async runSweep(): Promise<SweepSummary> {
    return this.sweep.run();
  }
}

/** Pub/Sub wraps the JSON payload in base64 in `message.data`. */
function decodePushData(body: PushEnvelope): Record<string, unknown> | null {
  const data = body?.message?.data;
  if (typeof data !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(data, 'base64').toString('utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
