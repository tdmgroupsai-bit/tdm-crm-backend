import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteManagerDto {
  @ApiProperty({ required: false, example: 'Resigned from the company' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;
}
