import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { LoginRateLimiter } from './login-rate-limiter.service';
import { PersonalAccessTokenService } from './personal-access-token.service';
import { TokenRedactionInterceptor } from './token-redaction.interceptor';

// Global because JwtAuthGuard, which every module's controllers use,
// needs PersonalAccessTokenService.
@Global()
@Module({
  providers: [PersonalAccessTokenService, LoginRateLimiter, { provide: APP_INTERCEPTOR, useClass: TokenRedactionInterceptor }],
  exports: [PersonalAccessTokenService, LoginRateLimiter],
})
export class AuthTokensModule {}
