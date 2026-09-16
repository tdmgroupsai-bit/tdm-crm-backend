import { Expose, Transform } from 'class-transformer';
import { LeadSource } from '@prisma/client';

export class PlatformIntegrationResponseDto {
  @Expose()
  id!: string;

  @Expose()
  platform!: LeadSource;

  // Constructed on the way out — never store the full URL in the DB,
  // only the token. Base URL comes from an env var (WEBHOOK_BASE_URL).
  @Expose()
  webhookUrl!: string;

  // Only include this in the response right after creation, or on an
  // explicit "reveal secret" action — not on every GET of the list.
  @Expose()
  webhookSecret?: string;

  @Expose()
  rmName?: string;

  @Expose()
  rmEmail?: string;

  @Expose()
  rmPhone?: string;

  @Expose()
  isActive!: boolean;

  @Expose()
  lastReceivedAt?: Date;

  @Expose()
  @Transform(({ value }) => value ?? null)
  fieldMapping?: Record<string, string> | null;

  @Expose()
  createdAt!: Date;
}
