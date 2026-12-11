import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app/app.module.js';
import { getTrustProxyHops } from './config/trust-proxy.config.js';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // CloudFront's front end (and an API Gateway in front of it) terminates
  // TLS and appends X-Forwarded-For. Without this, req.ip is the proxy address
  // and every browser tab shares one per-IP session limit.
  app.set('trust proxy', getTrustProxyHops());

  const globalPrefix = 'api';
  app.setGlobalPrefix(globalPrefix);

  const port = process.env['PORT'] ?? 3000;

  await app.listen(port, '0.0.0.0');

  console.log(
    `🚀 Application is running on: http://localhost:${port}/${globalPrefix}`
  );
}

bootstrap();
