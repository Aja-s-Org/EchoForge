import { Module, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppController } from './app.controller.js';
import { VoiceController } from './voice.controller.js';
import { EnhanceController } from './enhance.controller.js';
import { VoiceAdminController } from './voice-admin.controller.js';
import { AdminController } from './admin.controller.js';
import { AdminService } from '../admin/admin.service.js';
import { AdminUsersService } from '../admin/admin-users.service.js';
import { ADMIN_ROUTES_PATH, AdminAuthMiddleware } from '../middleware/admin-auth.middleware.js';
import { AdminAccessService } from '../auth/admin-access.service.js';
import { StorageService } from '../services/storage.service.js';
import { VoiceService } from '../services/voice.service.js';
import { DatabaseService } from '../services/database.service.js';
import { MetricsService } from '../services/metrics.service.js';
import { ErrorHandlerService } from '../services/error-handler.service.js';
import { VoiceInferenceService } from '../services/voice-inference.service.js';
import { AuthMiddleware } from '../middleware/auth.middleware.js';
import { CloudFrontOriginMiddleware } from '../middleware/cloudfront-origin.middleware.js';
import { WebSessionService } from '../auth/web-session.service.js';
import { WebApiKeyGuard } from '../auth/web-api-key.guard.js';
import { RateLimitHeadersFilter } from '../auth/rate-limit.filter.js';
import { WebSessionController } from './web-session.controller.js';
import { AccountController } from './account.controller.js';
import { AccountsService } from '../accounts/accounts.service.js';
import { AccountGuard } from '../auth/account.guard.js';
import { AccountTokenGuard } from '../auth/account-token.guard.js';
import { HistoryController } from './history.controller.js';
import { HistoryService } from '../services/history.service.js';
import { CreditsService } from '../credits/credits.service.js';
import { SettingsController } from './settings.controller.js';
import { AccountSettingsService } from '../accounts/account-settings.service.js';
import { AccountDeletionService } from '../accounts/account-deletion.service.js';
import { AccountDataCleaner } from '../accounts/account-data-cleaner.js';
import { AccountSecurityService } from '../accounts/account-security.service.js';
import { AccountAccessGuard } from '../auth/account-access.guard.js';
import {
  ACCOUNT_ACCESS_TOKEN_VERIFIER,
  CognitoAccessTokenVerifier,
} from '../auth/cognito-access-token-verifier.js';
import {
  ACCOUNT_TOKEN_VERIFIER,
  CognitoIdTokenVerifier,
} from '../auth/cognito-token-verifier.js';
import { TurnstileService } from '../auth/turnstile.service.js';
import { createJobStore, JOB_STORE } from '../jobs/job-store.factory.js';
import {
  CLONE_JOB_QUEUE,
  InMemoryCloneJobQueue,
} from '../jobs/job-queue.js';
import { SqsCloneJobQueue } from '../jobs/sqs-clone-job-queue.js';
import { JobQueueService } from '../jobs/job-queue.service.js';
import { JobEventsService, JOB_EVENT_HANDLER } from '../jobs/job-events.service.js';
import { JobDispatcherService } from '../jobs/job-dispatcher.service.js';
import { JobSweepService } from '../jobs/job-sweep.service.js';
import { JobFailureCleanup } from '../jobs/job-failure-cleanup.js';
import { CloneNotifier } from '../notifications/clone-notifier.js';
import { LocalQueueBridge } from '../jobs/local-queue-bridge.js';
import { createVoiceJobLauncher } from '../jobs/job-launcher.factory.js';
import { VOICE_JOB_LAUNCHER } from '../jobs/job-launcher.js';

@Module({
  imports: [],
  controllers: [
    AppController,
    VoiceController,
    // Standalone voice enhancement (#162).
    EnhanceController,
    VoiceAdminController,
    AdminController,
    WebSessionController,
    AccountController,
    HistoryController,
    SettingsController,
  ],
  providers: [
    {
      provide: JOB_STORE,
      useFactory: () => createJobStore(),
    },
    StorageService,
    VoiceService,
    DatabaseService,
    MetricsService,
    ErrorHandlerService,
    VoiceInferenceService,
    {
      provide: CLONE_JOB_QUEUE,
      useFactory: () =>
        process.env['CLOUD_PROVIDER'] === 'aws'
          ? new SqsCloneJobQueue()
          : new InMemoryCloneJobQueue(),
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
      ],
    },
    JobDispatcherService,
    JobSweepService,
    JobFailureCleanup,
    // "Clone finished" emails (#120): SES on AWS, logged locally.
    CloneNotifier,
    LocalQueueBridge,
    TurnstileService,
    WebSessionService,
    WebApiKeyGuard,
    // Accounts (#114): both read the COGNITO_* environment at startup.
    {
      provide: AccountsService,
      useFactory: () => new AccountsService(),
    },
    {
      provide: ACCOUNT_TOKEN_VERIFIER,
      useFactory: () => new CognitoIdTokenVerifier(),
    },
    AccountGuard,
    AccountTokenGuard,
    HistoryService,
    // Credits (#115): balances and the sign-up claim.
    CreditsService,
    // Settings and account deletion (#116).
    {
      provide: AccountSettingsService,
      useFactory: () => new AccountSettingsService(),
    },
    {
      provide: ACCOUNT_ACCESS_TOKEN_VERIFIER,
      useFactory: () => new CognitoAccessTokenVerifier(),
    },
    AccountAccessGuard,
    AccountDataCleaner,
    AccountDeletionService,
    {
      provide: AccountSecurityService,
      useFactory: (
        database: DatabaseService,
        settings: AccountSettingsService
      ) => new AccountSecurityService(database, settings),
      inject: [DatabaseService, AccountSettingsService],
    },
    // Admin tools (#117): Cognito admin calls and the reports behind them.
    {
      provide: AdminUsersService,
      useFactory: () => new AdminUsersService(),
    },
    AdminService,
    AdminAccessService,
    AdminAuthMiddleware,
    {
      provide: APP_FILTER,
      useClass: RateLimitHeadersFilter,
    },
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    // When CloudFront is in front of the Function URL (#79 follow-up), reject
    // HTTP requests missing the secret origin header. Not configured in local
    // dev, so no-op there.
    consumer
      .apply(CloudFrontOriginMiddleware)
      .forRoutes({ path: '*path', method: RequestMethod.ALL });

    consumer
      .apply(AuthMiddleware)
      .forRoutes(
        // These routes must keep rejecting web tokens. The four browser routes
        // use WebApiKeyGuard instead because they accept both credentials.
        { path: 'voice/clone-with-upload', method: RequestMethod.POST }
      );

    // The admin routes also accept a Cognito ID token (#117); only members
    // of the `admin` group get the role RolesGuard checks there.
    consumer
      .apply(AdminAuthMiddleware)
      .forRoutes({ path: ADMIN_ROUTES_PATH, method: RequestMethod.ALL });
  }
}
