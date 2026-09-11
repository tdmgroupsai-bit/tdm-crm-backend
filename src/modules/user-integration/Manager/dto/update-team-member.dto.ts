import { IsBoolean, IsOptional, IsString } from 'class-validator';

// role and managerId are intentionally NOT editable here — role changes
// and re-parenting to a different manager are sensitive enough to warrant
// their own endpoint/audit trail rather than a generic PATCH field.
export class UpdateTeamMemberDto {
  @IsOptional()
  @IsString()
  firstName?: string;

  @IsOptional()
  @IsString()
  lastName?: string;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
