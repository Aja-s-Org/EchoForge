import { Module, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { AppController } from './app.controller';
import { VoiceController } from './voice.controller';
import { VoiceAdminController } from './voice-admin.controller';
import { InternalController } from './internal.controller';
import { StorageService } from '../services/storage.service';
import { VoiceService } from '../services/voice.service';
import { DatabaseService } from '../services/database.service';
import { MetricsService } from '../services/metrics.service';
import { CleanupService } from '../services/cleanup.service';
import { ErrorHandlerService } from '../services/error-handler.service';
import { VoiceInferenceService } from '../services/voice-inference.service';
import { AuthMiddleware } from '../middleware/auth.middleware';
import { InternalAuthGuard } from '../auth/internal-auth.guard';
import {
  GoogleOidcTokenVerifier,
  OIDC_TOKEN_VERIFIER,
} from '../auth/oidc-token-verifier';
import { createJobStore, JOB_STORE } from '../jobs/job-store.factory';
import { GoogleApiClient } from '../jobs/google-api-client';
import {
  CLONE_JOB_QUEUE,
  InMemoryCloneJobQueue,
  PubSubCloneJobQueue,
} from '../jobs/job-queue';
import { JobQueueService } from '../jobs/job-queue.service';
import { JobEventsService, JOB_EVENT_HANDLER } from '../jobs/job-events.service';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import { JobSweepService } from '../jobs/job-sweep.service';
import { LocalQueueBridge } from '../jobs/local-queue-bridge';
import { createVoiceJobLauncher } from '../jobs/job-launcher.factory';
import { VOICE_JOB_LAUNCHER } from '../jobs/job-launcher';

@Module({
  imports: [],
  controllers: [AppController, VoiceController, VoiceAdminController, InternalController],
  providers: [
    {
      provide: JOB_STORE,
      useFactory: () => createJobStore(),
    },
    StorageService,
    VoiceService,
    DatabaseService,
    MetricsService,
    CleanupService,
    ErrorHandlerService,
    VoiceInferenceService,
    GoogleApiClient,
    {
      provide: CLONE_JOB_QUEUE,
      useFactory: (api: GoogleApiClient) =>
        process.env['CLOUD_PROVIDER'] === 'gcp'
          ? new PubSubCloneJobQueue(api)
          : new InMemoryCloneJobQueue(),
      inject: [GoogleApiClient],
    },
    JobQueueService,
    JobEventsService,
    {
      provide: JOB_EVENT_HANDLER,
      useExisting: JobEventsService,
    },
    {
      provide: VOICE_JOB_LAUNCHER,
      useFactory: createVoiceJobLauncher,
      inject: [
        JOB_STORE,
        StorageService,
        VoiceInferenceService,
        JOB_EVENT_HANDLER,
        GoogleApiClient,
      ],
    },
    JobDispatcherService,
    JobSweepService,
    LocalQueueBridge,
    {
      provide: OIDC_TOKEN_VERIFIER,
      useClass: GoogleOidcTokenVerifier,
    },
    InternalAuthGuard,
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    // Internal Pub/Sub and Scheduler routes are deliberately not listed here;
    // they authenticate with Google-signed OIDC tokens instead of API keys.
    consumer
      .apply(AuthMiddleware)
      .forRoutes(
        { path: 'voice/clone', method: RequestMethod.POST },
        { path: 'voice/jobs/:jobId', method: RequestMethod.GET },
        { path: 'voice/results/:jobId', method: RequestMethod.GET },
        { path: 'voice/clone-with-upload', method: RequestMethod.POST },
        { path: 'voice/admin/*', method: RequestMethod.ALL }
      );
  }
}
