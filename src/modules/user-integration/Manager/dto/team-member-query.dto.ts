import { IsBoolean, IsIn, IsOptional, IsUUID } from 'class-validator';
import { Type } from 'class-transformer';
import { UserRole } from '@prisma/client';

export class TeamMemberQueryDto {
  @IsOptional()
  @IsIn([UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES])
  role?: UserRole;

  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsUUID()
  projectId?: string;

  @IsOptional()
  @Type(() => Number)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  pageSize?: number = 25;
}
