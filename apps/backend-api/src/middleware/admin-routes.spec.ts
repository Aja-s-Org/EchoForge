import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Controller,
  Get,
  INestApplication,
  Injectable,
  Logger,
  MiddlewareConsumer,
  Module,
  NestMiddleware,
  NestModule,
  RequestMethod,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import type { AddressInfo } from 'node:net';
import { ADMIN_ROUTES_PATH } from './admin-auth.middleware.js';

/** Stands in for AdminAuthMiddleware: marks the requests it runs on. */
@Injectable()
class MarkMiddleware implements NestMiddleware {
  use(_req: Request, res: Response, next: NextFunction): void {
    res.setHeader('x-admin-middleware', 'yes');
    next();
  }
}

@Controller('voice')
class RoutesController {
  @Get('admin/usage')
  usage(): string {
    return 'ok';
  }

  @Get('admin/clones/:jobId')
  clone(): string {
    return 'ok';
  }

  @Get('clone-status')
  other(): string {
    return 'ok';
  }
}

@Module({ controllers: [RoutesController], providers: [MarkMiddleware] })
class RoutesModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(MarkMiddleware).forRoutes({ path: ADMIN_ROUTES_PATH, method: RequestMethod.ALL });
  }
}

/** The admin middleware's route pattern under the same 'api' prefix as lambda.ts (#157). */
describe('ADMIN_ROUTES_PATH', () => {
  let app: INestApplication;
  let baseUrl: string;
  const warn = vi.spyOn(Logger.prototype, 'warn');

  beforeAll(async () => {
    app = await NestFactory.create(RoutesModule, { logger: ['warn', 'error'] });
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}/api`;
    // Nest's first import can take over the default 10 s on a cold run.
  }, 60_000);

  afterAll(async () => {
    await app.close();
    warn.mockRestore();
  });

  it('runs the middleware on every admin route', async () => {
    for (const path of ['/voice/admin/usage', '/voice/admin/clones/abc123']) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get('x-admin-middleware'), path).toBe('yes');
    }
  });

  it('leaves other voice routes alone', async () => {
    const res = await fetch(`${baseUrl}/voice/clone-status`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-admin-middleware')).toBeNull();
  });

  it('needs no legacy route conversion', () => {
    const messages = warn.mock.calls.map((call) => String(call[0]));
    expect(messages.filter((m) => m.includes('Unsupported route path'))).toEqual([]);
  });
});
