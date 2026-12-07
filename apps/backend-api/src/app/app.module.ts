import { Module, MiddlewareConsumer, RequestMethod } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AppController } from './app.controller';
import { VoiceController } from './voice.controller';
import { VoiceAdminController } from './voice-admin.controller';
import { AdminController } from './admin.controller';
import { AdminService } from '../admin/admin.service';
import { AdminUsersService } from '../admin/admin-users.service';
import { ADMIN_ROUTES_PATH, AdminAuthMiddleware } from '../middleware/admin-auth.middleware';
import { AdminAccessService } from '../auth/admin-access.service';
import { InternalController } from './internal.controller';
import { StorageService } from '../services/storage.service';
import { VoiceService } from '../services/voice.service';
import { DatabaseService } from '../services/database.service';
import { MetricsService } from '../services/metrics.service';
import { ErrorHandlerService } from '../services/error-handler.service';
import { VoiceInferenceService } from '../services/voice-inference.service';
import { AuthMiddleware } from '../middleware/auth.middleware';
import { CloudFrontOriginMiddleware } from '../middleware/cloudfront-origin.middleware';
import { InternalAuthGuard } from '../auth/internal-auth.guard';
import { WebSessionService } from '../auth/web-session.service';
import { WebApiKeyGuard } from '../auth/web-api-key.guard';
import { RateLimitHeadersFilter } from '../auth/rate-limit.filter';
import { WebSessionController } from './web-session.controller';
import { AccountController } from './account.controller';
import { AccountsService } from '../accounts/accounts.service';
import { AccountGuard } from '../auth/account.guard';
import { AccountTokenGuard } from '../auth/account-token.guard';
import { HistoryController } from './history.controller';
import { HistoryService } from '../services/history.service';
import { CreditsService } from '../credits/credits.service';
import { SettingsController } from './settings.controller';
import { AccountSettingsService } from '../accounts/account-settings.service';
import { AccountDeletionService } from '../accounts/account-deletion.service';
import { AccountDataCleaner } from '../accounts/account-data-cleaner';
import { AccountSecurityService } from '../accounts/account-security.service';
import { AccountAccessGuard } from '../auth/account-access.guard';
import {
  ACCOUNT_ACCESS_TOKEN_VERIFIER,
  CognitoAccessTokenVerifier,
} from '../auth/cognito-access-token-verifier';
import {
  ACCOUNT_TOKEN_VERIFIER,
  CognitoIdTokenVerifier,
} from '../auth/cognito-token-verifier';
import { TurnstileService } from '../auth/turnstile.service';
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
import { SqsCloneJobQueue } from '../jobs/sqs-clone-job-queue';
import { JobQueueService } from '../jobs/job-queue.service';
import { JobEventsService, JOB_EVENT_HANDLER } from '../jobs/job-events.service';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import { JobSweepService } from '../jobs/job-sweep.service';
import { JobFailureCleanup } from '../jobs/job-failure-cleanup';
import { CloneNotifier } from '../notifications/clone-notifier';
import { LocalQueueBridge } from '../jobs/local-queue-bridge';
import { createVoiceJobLauncher } from '../jobs/job-launcher.factory';
import { VOICE_JOB_LAUNCHER } from '../jobs/job-launcher';

@Module({
  imports: [],
  controllers: [
    AppController,
    VoiceController,
    VoiceAdminController,
    AdminController,
    InternalController,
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
    GoogleApiClient,
    {
      provide: CLONE_JOB_QUEUE,
      useFactory: (api: GoogleApiClient) => {
        switch (process.env['CLOUD_PROVIDER']) {
          case 'gcp':
            return new PubSubCloneJobQueue(api);
          case 'aws':
            return new SqsCloneJobQueue();
          default:
            return new InMemoryCloneJobQueue();
        }
      },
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
    JobFailureCleanup,
    // "Clone finished" emails (#120): SES on AWS, logged locally.
    CloneNotifier,
    LocalQueueBridge,
    {
      provide: OIDC_TOKEN_VERIFIER,
      useClass: GoogleOidcTokenVerifier,
    },
    InternalAuthGuard,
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

    // Internal Pub/Sub and Scheduler routes are deliberately not listed here;
    // they authenticate with Google-signed OIDC tokens instead of API keys.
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
