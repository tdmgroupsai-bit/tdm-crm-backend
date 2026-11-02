import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

interface Window {
  count: number;
  resetAt: number;
}

export interface RateRule {
  /** Counter namespace, e.g. "login-fail-account". */
  bucket: string;
  max: number;
  windowMs: number;
  message: (minutes: number) => string;
}

const MINUTE = 60_000;
const minutes = (ms: number) => Math.max(1, Math.ceil(ms / MINUTE));

/**
 * In-memory counters for sign-in and password-reset abuse. One process only:
 * the backend already has to run as a single instance (in-process cron jobs,
 * see DEPLOYMENT.md §12), so nothing is shared between processes.
 *
 * Limits (env, per 15 minutes by default):
 *   LOGIN_MAX_FAILURES_PER_ACCOUNT  5   wrong passwords for one email
 *   LOGIN_MAX_FAILURES_PER_IP       20  wrong passwords from one IP
 *   PASSWORD_RESET_MAX_PER_ACCOUNT  3   reset codes emailed to one address
 *   PASSWORD_RESET_MAX_PER_IP       10  reset codes / reset attempts from one IP
 *   AUTH_RATE_WINDOW_MINUTES        15
 */
@Injectable()
export class LoginRateLimiter {
  private readonly windows = new Map<string, Window>();
  private calls = 0;

  readonly loginFailuresPerAccount: RateRule;
  readonly loginFailuresPerIp: RateRule;
  readonly resetsPerAccount: RateRule;
  readonly resetsPerIp: RateRule;

  constructor(config: ConfigService) {
    const windowMs = Number(config.get('AUTH_RATE_WINDOW_MINUTES', 15)) * MINUTE;
    const limit = (key: string, fallback: number) => Number(config.get(key, fallback));
    const tryLater = (what: string) => (m: number) => `${what} Try again in ${m} minute${m === 1 ? '' : 's'}.`;

    this.loginFailuresPerAccount = {
      bucket: 'login-fail-account',
      max: limit('LOGIN_MAX_FAILURES_PER_ACCOUNT', 5),
      windowMs,
      message: tryLater('Too many failed sign-in attempts for this account. Sign-in is paused, or reset your password.'),
    };
    this.loginFailuresPerIp = {
      bucket: 'login-fail-ip',
      max: limit('LOGIN_MAX_FAILURES_PER_IP', 20),
      windowMs,
      message: tryLater('Too many failed sign-in attempts from your network.'),
    };
    this.resetsPerAccount = {
      bucket: 'reset-account',
      max: limit('PASSWORD_RESET_MAX_PER_ACCOUNT', 3),
      windowMs,
      message: tryLater('Too many password-reset requests for this account.'),
    };
    this.resetsPerIp = {
      bucket: 'reset-ip',
      max: limit('PASSWORD_RESET_MAX_PER_IP', 10),
      windowMs,
      message: tryLater('Too many password-reset attempts from your network.'),
    };
  }

  /** Throws 429 when any (rule, key) pair has used up its allowance. Missing keys are skipped. */
  assertAllowed(...checks: Array<[RateRule, string | undefined]>): void {
    const now = Date.now();
    for (const [rule, key] of checks) {
      if (!key) continue;
      const window = this.windows.get(`${rule.bucket}:${key}`);
      if (window && window.resetAt > now && window.count >= rule.max) {
        throw new HttpException(rule.message(minutes(window.resetAt - now)), HttpStatus.TOO_MANY_REQUESTS);
      }
    }
  }

  record(...checks: Array<[RateRule, string | undefined]>): void {
    const now = Date.now();
    for (const [rule, key] of checks) {
      if (!key) continue;
      const id = `${rule.bucket}:${key}`;
      const window = this.windows.get(id);
      if (!window || window.resetAt <= now) this.windows.set(id, { count: 1, resetAt: now + rule.windowMs });
      else window.count++;
    }
    if (++this.calls % 500 === 0) this.sweep(now);
  }

  clear(rule: RateRule, key: string | undefined): void {
    if (key) this.windows.delete(`${rule.bucket}:${key}`);
  }

  private sweep(now: number): void {
    for (const [id, window] of this.windows) if (window.resetAt <= now) this.windows.delete(id);
  }
}
