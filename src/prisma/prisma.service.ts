import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { currentRequestContext } from '../common/auth/request-context';

/**
 * Lead history written during a request made with a personal access token
 * (the AI connector) is tagged with that token's name: metadata.via = "Claude".
 */
function tagLeadActivityWithVia(params: Prisma.MiddlewareParams): void {
  const context = currentRequestContext();
  if (!context?.via || params.model !== 'LeadActivityLog' || !['create', 'createMany'].includes(params.action)) return;
  const tag = (row: any) => {
    if (!row || typeof row !== 'object') return;
    const metadata = row.metadata;
    if (metadata === undefined || metadata === null) row.metadata = { via: context.via, viaTokenId: context.viaTokenId };
    // Plain objects only: Prisma's JsonNull/DbNull markers are left as they are.
    else if (Object.getPrototypeOf(metadata) === Object.prototype) row.metadata = { ...metadata, via: context.via, viaTokenId: context.viaTokenId };
  };
  const data = params.args?.data;
  if (Array.isArray(data)) data.forEach(tag);
  else tag(data);
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    super({
      log: [
        { emit: 'event', level: 'warn' },
        { emit: 'event', level: 'error' },
      ],
    });
  }

  async onModuleInit(): Promise<void> {
    // $use is deprecated in favour of client extensions but still supported in Prisma 5,
    // and unlike $extends it keeps PrismaService itself the client every module injects.
    this.$use(async (params, next) => {
      tagLeadActivityWithVia(params);
      return next(params);
    });
    await this.$connect();
    this.logger.log('Connected to PostgreSQL via Prisma');
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
