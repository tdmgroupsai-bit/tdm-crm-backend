import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString, Matches } from 'class-validator';

export class UpdateManagerDto {
  @ApiProperty({ required: false, example: 'manager@aakashrealty.com' })
  @IsOptional()
  @IsEmail()
  email?: string;

  @ApiProperty({ required: false, example: 'Ravi' })
  @IsOptional()
  @IsString()
  firstName?: string;

  @ApiProperty({ required: false, example: 'Kumar' })
  @IsOptional()
  @IsString()
  lastName?: string;

  // null clears the stored number; omitting the field leaves it unchanged.
  @ApiProperty({ required: false, nullable: true, example: '+919876543210' })
  @IsOptional()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'phone must be a valid phone number' })
  phone?: string | null;
}
