import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsOptional, IsString } from 'class-validator';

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
}
