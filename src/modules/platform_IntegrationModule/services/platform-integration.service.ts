import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PlatformIntegration, Prisma, UserRole } from '@prisma/client/default.js';
import { PrismaService } from '../../../prisma/prisma.service';
import { CreatePlatformIntegrationDto } from '../dto/create-platform-integration.dto';
import { UpdatePlatformIntegrationDto } from '../dto/update-platform-integration.dto';

@Injectable()
export class PlatformIntegrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  private buildWebhookUrl(token: string): string {
    const base = this.config.get<string>('WEBHOOK_BASE_URL');

    if (!base) {
      throw new Error('WEBHOOK_BASE_URL is not set in the environment');
    }

    return `${base}/webhooks/leads/${token}`;
  }

  // The webhook URL embeds the webhook token, which on its own is enough to
  // post leads into the org — so it's a credential, same as the secret.
  // Only Admin/Super Admin may see either; everyone else (Managers) gets the
  // monitoring fields only.
  private canSeeCredentials(role: UserRole): boolean {
    return role === UserRole.ADMIN || role === UserRole.SUPER_ADMIN;
  }

  private toResponse(integration: PlatformIntegration, includeSecret = false, includeCredentials = true) {
    const { webhookSecret, webhookToken, ...rest } = integration;
    if (!includeCredentials) {
      return rest;
    }
    return {
      ...rest,
      webhookUrl: this.buildWebhookUrl(webhookToken),
      ...(includeSecret ? { webhookSecret } : {}),
    };
  }

  async create(organizationId: string, dto: CreatePlatformIntegrationDto) {
    const existing = await this.prisma.platformIntegration.findUnique({
      where: {
        organizationId_platform: { organizationId, platform: dto.platform },
      },
    });

    if (existing) {
      throw new ConflictException(
        `${dto.platform} is already integrated for this organization`,
      );
    }

    const integration = await this.prisma.platformIntegration.create({
      data: {
        organizationId,
        platform: dto.platform,
        rmName: dto.rmName,
        rmEmail: dto.rmEmail,
        rmPhone: dto.rmPhone,
      },
    });

    return this.toResponse(integration, true);
  }

  async findAllForOrg(organizationId: string, role: UserRole) {
    const integrations = await this.prisma.platformIntegration.findMany({
      where: { organizationId },
      orderBy: { createdAt: 'desc' },
    });
    return integrations.map((i) => this.toResponse(i, false, this.canSeeCredentials(role)));
  }

  async findOneForOrg(id: string, organizationId: string, role: UserRole) {
    const integration = await this.findOrThrow(id, organizationId);
    return this.toResponse(integration, false, this.canSeeCredentials(role));
  }

  async revealSecret(id: string, organizationId: string) {
    const integration = await this.findOrThrow(id, organizationId);
    return this.toResponse(integration, true);
  }

  async update(
    id: string,
    organizationId: string,
    dto: UpdatePlatformIntegrationDto,
  ) {
    await this.findOrThrow(id, organizationId);

    // platform excluded on purpose — it's the identity of the
    // integration the webhook token was generated for. Changing it
    // post-setup would silently break an already-configured webhook.
    const { platform, ...updatableFields } = dto;

    try {
      const updated = await this.prisma.platformIntegration.update({
        where: { id },
        data: updatableFields,
      });

      return this.toResponse(updated, false);
    } catch (err) {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException(
          'Update would conflict with an existing platform integration',
        );
      }
      throw err;
    }
  }

  async deactivate(id: string, organizationId: string) {
    await this.findOrThrow(id, organizationId);

    const updated = await this.prisma.platformIntegration.update({
      where: { id },
      data: { isActive: false },
    });

    return this.toResponse(updated, false);
  }

  private async findOrThrow(
    id: string,
    organizationId: string,
  ): Promise<PlatformIntegration> {
    const integration = await this.prisma.platformIntegration.findFirst({
      where: { id, organizationId },
    });

    if (!integration) {
      throw new NotFoundException('Platform integration not found');
    }

    return integration;
  }
}