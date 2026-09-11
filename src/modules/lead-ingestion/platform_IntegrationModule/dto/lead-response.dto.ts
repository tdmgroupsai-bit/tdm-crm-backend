import { Expose } from 'class-transformer';
import { LeadSource, LeadStatus } from '@prisma/client';

export class LeadResponseDto {
  @Expose()
  id!: string;

  @Expose()
  source!: LeadSource;

  @Expose()
  fullName!: string;

  @Expose()
  phone!: string;

  @Expose()
  email?: string;

  @Expose()
  propertyInterest?: string;

  @Expose()
  unitType?: string;

  @Expose()
  budgetMin?: number;

  @Expose()
  budgetMax?: number;

  @Expose()
  city?: string;

  @Expose()
  message?: string;

  @Expose()
  status!: LeadStatus;

  @Expose()
  assignedToId?: string;

  @Expose()
  receivedAt?: Date;

  @Expose()
  createdAt!: Date;
}
