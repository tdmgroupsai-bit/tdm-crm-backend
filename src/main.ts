import 'reflect-metadata';
import * as dotenv from 'dotenv';
dotenv.config();

import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe, Logger } from '@nestjs/common';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { HttpExceptionFilter } from './common/filters/http-exception.filter';
import { requestContextMiddleware } from './common/auth/request-context';

/**
 * Which proxies' X-Forwarded-For to believe when working out the caller's IP
 * (used by the sign-in rate limits). Default: the host itself and private
 * networks, i.e. the host's Nginx and the AI connector on the Docker network.
 * Set TRUST_PROXY=false when the backend is reachable directly, or to a number
 * of hops or a list of addresses/subnets.
 */
function trustProxySetting(): boolean | number | string {
  const raw = (process.env.TRUST_PROXY ?? 'loopback, linklocal, uniquelocal').trim();
  if (raw === 'false') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

/** API docs at /api/docs: on by default except in production, where SWAGGER_ENABLED=true turns them back on. */
function swaggerEnabled(): boolean {
  if (process.env.SWAGGER_ENABLED) return process.env.SWAGGER_ENABLED === 'true';
  return process.env.NODE_ENV !== 'production';
}

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  const corsOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(',').map((origin) => origin.trim())
    : [];

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // Keeps the exact request bytes on req.rawBody — the WhatsApp webhook
    // verifies Meta's X-Hub-Signature-256 HMAC against them.
    rawBody: true,
    cors: {
      origin: corsOrigins,
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
      allowedHeaders: ['Content-Type', 'Authorization', 'x-webhook-secret'],
      credentials: false,
    },
  });

  app.set('trust proxy', trustProxySetting());
  app.use(requestContextMiddleware);

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());

  if (swaggerEnabled()) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('Real Estate CRM API')
      .setDescription(
        'Multi-tenant Real Estate CRM backend: authentication & RBAC, lead ingestion & allocation, employee performance reporting.',
      )
      .setVersion('1.0')
      .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }, 'access-token')
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('api/docs', app, document);
  }

  const port = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  await app.listen(port);
  logger.log(`Application listening on port ${port}`);
  logger.log(`CORS enabled for: ${corsOrigins.join(', ') || '(none configured)'}`);
  logger.log(swaggerEnabled() ? `Swagger docs available at /api/docs` : 'Swagger docs are off (set SWAGGER_ENABLED=true to turn them on)');
}

bootstrap();