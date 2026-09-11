import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteUserDto {
  @ApiProperty({ required: false, example: 'Account no longer with the organization' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}