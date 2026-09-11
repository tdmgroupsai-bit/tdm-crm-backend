import { IsEmail, IsIn, IsOptional, IsString, IsUUID, MinLength, IsArray } from 'class-validator';
import { UserRole } from '@prisma/client';

// Deliberately IsIn (not IsEnum against full UserRole) — a manager must
// never be able to create a MANAGER/ADMIN/SUPER_ADMIN account via this DTO.
export class CreateTeamMemberDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(8)
  password!: string;

  @IsString()
  firstName!: string;

  @IsString()
  lastName!: string;

  @IsIn([UserRole.AGENT, UserRole.PRESALES, UserRole.POSTSALES])
  role!: UserRole;

  // Optional: categorize into project(s) at creation time
  @IsOptional()
  @IsArray()
  @IsUUID('4', { each: true })
  projectIds?: string[];
}
