import { IsEmail, IsIn, IsOptional, IsString, IsUUID, MinLength, IsArray } from 'class-validator';
import { Transform } from 'class-transformer';
import { UserRole } from '@prisma/client';

// Deliberately IsIn (not IsEnum against full UserRole) — a manager must
// never be able to create a MANAGER/ADMIN/SUPER_ADMIN account via this DTO.
export class CreateTeamMemberDto {
  // Lower-cased on the way in: login looks the account up by
  // email.toLowerCase(), so an address stored with any capitals could never
  // be signed into.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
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
