import { AsyncLocalStorage } from 'async_hooks';

/** Per-request facts that code deep in a service (or a Prisma middleware) may need. */
export interface RequestContext {
  /** Set when the request came in with a personal access token: that token's name, e.g. "Claude". */
  via?: string;
  viaTokenId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Express middleware: gives every request its own context object. */
export function requestContextMiddleware(_req: unknown, _res: unknown, next: () => void): void {
  storage.run({}, next);
}

export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}
