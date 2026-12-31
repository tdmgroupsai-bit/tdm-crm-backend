import { ApprovalDecision } from '@prisma/client';
import { IsEnum, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class DesignationChangeRequestDto {
  @IsUUID()
  toDesignationId!: string;

  /** Needed when the person's current manager would no longer be senior to them. */
  @IsOptional()
  @IsUUID()
  newManagerId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class LeadTakeoverRequestDto {
  @IsUUID()
  leadId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class DecideApprovalDto {
  @IsEnum(ApprovalDecision)
  decision!: ApprovalDecision;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  comment?: string;
}

export class ApprovalListQueryDto {
  @IsOptional()
  @IsIn(['inbox', 'mine', 'all'])
  box?: 'inbox' | 'mine' | 'all';
}
