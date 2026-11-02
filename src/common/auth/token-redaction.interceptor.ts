import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, map } from 'rxjs';
import { AuthenticatedUser } from '../decorators/current-user.decorator';

/**
 * Fields an app acting for the user must never receive: integration secrets
 * (lead-portal webhook URL/secret, WhatsApp verify token) and credentials.
 * Whatever such an app reads may end up in an AI chat.
 */
const SECRET_KEYS = new Set([
  'webhookSecret',
  'webhookToken',
  'webhookUrl',
  'verifyToken',
  'accessToken',
  'refreshToken',
  'appSecret',
  'accessTokenEncrypted',
  'appSecretEncrypted',
  'passwordHash',
  'tempPassword',
]);
const MAX_DEPTH = 12;

const isPlainObject = (value: object) => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

export function redactSecrets(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, depth + 1));
  // Class instances (Prisma Decimals, Dates, StreamableFile…) pass through untouched.
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (!SECRET_KEYS.has(key)) out[key] = redactSecrets(inner, depth + 1);
  }
  return out;
}

/** Strips SECRET_KEYS from JSON responses to requests made with a personal access token. */
@Injectable()
export class TokenRedactionInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const user: AuthenticatedUser | undefined = context.switchToHttp().getRequest().user;
    if (!user?.tokenId) return next.handle();
    return next.handle().pipe(map((body) => redactSecrets(body)));
  }
}
