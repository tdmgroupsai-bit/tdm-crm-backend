import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { WhatsAppIntegration, WhatsAppIntegrationStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { EncryptionService } from '../../../common/crypto/encryption.service';
import { ConnectWhatsAppIntegrationDto } from '../dto/connect-whatsapp-integration.dto';
import { UpdateWhatsAppIntegrationDto } from '../dto/update-whatsapp-integration.dto';
import { MetaApiError, MetaWhatsAppClientService } from './meta-whatsapp-client.service';

@Injectable()
export class WhatsAppIntegrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly encryption: EncryptionService,
    private readonly metaClient: MetaWhatsAppClientService,
  ) {}

  private buildWebhookUrl(slug: string): string {
    const base = this.config.get<string>('WEBHOOK_BASE_URL');
    if (!base) {
      throw new Error('WEBHOOK_BASE_URL is not set in the environment');
    }
    return `${base}/webhooks/whatsapp/${slug}`;
  }

  private toResponse(integration: WhatsAppIntegration, includeVerifyToken = false) {
    const { accessTokenEncrypted, verifyToken, webhookSlug, ...rest } = integration;
    return {
      ...rest,
      webhookUrl: this.buildWebhookUrl(webhookSlug),
      ...(includeVerifyToken ? { verifyToken } : {}),
    };
  }

  /** Live credential check against Meta before anything gets saved — catches typos/expired tokens up front. */
  private async validateWithMeta(
    wabaId: string,
    phoneNumberId: string,
    accessToken: string,
  ): Promise<{ verifiedName?: string; displayPhoneNumber?: string }> {
    try {
      const [phone, waba] = await Promise.all([
        this.metaClient.fetchPhoneNumberDetails(phoneNumberId, accessToken),
        this.metaClient.fetchWabaDetails(wabaId, accessToken),
      ]);

      if (phone.id !== phoneNumberId || waba.id !== wabaId) {
        throw new BadRequestException(
          'Meta returned unexpected IDs for the given credentials — double-check the WABA ID and Phone Number ID',
        );
      }

      return { verifiedName: phone.verified_name ?? waba.name, displayPhoneNumber: phone.display_phone_number };
    } catch (err) {
      if (err instanceof MetaApiError) {
        throw new BadRequestException(
          `Meta rejected these credentials: ${err.message}${err.code ? ` (code ${err.code})` : ''}`,
        );
      }
      throw err;
    }
  }

  async connect(organizationId: string, dto: ConnectWhatsAppIntegrationDto) {
    const existing = await this.prisma.whatsAppIntegration.findUnique({ where: { organizationId } });
    if (existing) {
      throw new ConflictException(
        'WhatsApp is already connected for this organization — disconnect the existing integration first, or update it instead',
      );
    }

    const { verifiedName, displayPhoneNumber } = await this.validateWithMeta(
      dto.wabaId,
      dto.phoneNumberId,
      dto.accessToken,
    );

    const integration = await this.prisma.whatsAppIntegration.create({
      data: {
        organizationId,
        wabaId: dto.wabaId,
        phoneNumberId: dto.phoneNumberId,
        displayPhoneNumber: dto.displayPhoneNumber ?? displayPhoneNumber,
        businessName: dto.businessName ?? verifiedName,
        businessManagerId: dto.businessManagerId,
        accessTokenEncrypted: this.encryption.encrypt(dto.accessToken),
        webhookSlug: crypto.randomBytes(24).toString('hex'),
        verifyToken: crypto.randomBytes(32).toString('hex'),
        status: WhatsAppIntegrationStatus.PENDING,
      },
    });

    return this.toResponse(integration, true);
  }

  async getForOrg(organizationId: string) {
    const integration = await this.prisma.whatsAppIntegration.findUnique({ where: { organizationId } });
    if (!integration) {
      throw new NotFoundException('WhatsApp is not connected for this organization yet');
    }
    return this.toResponse(integration, false);
  }

  async revealVerifyToken(organizationId: string) {
    const integration = await this.findOrThrow(organizationId);
    return this.toResponse(integration, true);
  }

  async update(organizationId: string, dto: UpdateWhatsAppIntegrationDto) {
    const integration = await this.findOrThrow(organizationId);

    let accessTokenEncrypted: string | undefined;
    let metaDisplayPhoneNumber: string | undefined;
    let metaVerifiedName: string | undefined;

    if (dto.accessToken) {
      const validated = await this.validateWithMeta(
        integration.wabaId,
        integration.phoneNumberId,
        dto.accessToken,
      );
      accessTokenEncrypted = this.encryption.encrypt(dto.accessToken);
      metaDisplayPhoneNumber = validated.displayPhoneNumber;
      metaVerifiedName = validated.verifiedName;
    }

    const updated = await this.prisma.whatsAppIntegration.update({
      where: { organizationId },
      data: {
        ...(accessTokenEncrypted ? { accessTokenEncrypted, lastError: null } : {}),
        displayPhoneNumber: dto.displayPhoneNumber ?? metaDisplayPhoneNumber ?? undefined,
        businessName: dto.businessName ?? metaVerifiedName ?? undefined,
        businessManagerId: dto.businessManagerId,
        isActive: dto.isActive,
        // A token rotation re-proves the credentials work, so a previously
        // FAILED integration is worth giving another shot at verification.
        ...(accessTokenEncrypted && integration.status === WhatsAppIntegrationStatus.FAILED
          ? { status: WhatsAppIntegrationStatus.PENDING }
          : {}),
      },
    });

    return this.toResponse(updated, false);
  }

  async disable(organizationId: string) {
    await this.findOrThrow(organizationId);
    const updated = await this.prisma.whatsAppIntegration.update({
      where: { organizationId },
      data: { isActive: false },
    });
    return this.toResponse(updated, false);
  }

  async enable(organizationId: string) {
    await this.findOrThrow(organizationId);
    const updated = await this.prisma.whatsAppIntegration.update({
      where: { organizationId },
      data: { isActive: true },
    });
    return this.toResponse(updated, false);
  }

  private async findOrThrow(organizationId: string): Promise<WhatsAppIntegration> {
    const integration = await this.prisma.whatsAppIntegration.findUnique({ where: { organizationId } });
    if (!integration) {
      throw new NotFoundException('WhatsApp is not connected for this organization yet');
    }
    return integration;
  }
}
