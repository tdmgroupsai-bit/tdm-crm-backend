import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class DeleteUserDto {
  @ApiProperty({ required: false, example: 'Account no longer with the organization' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  reason?: string;

  @ApiProperty({
    example: 'delete',
    description: 'Must be the literal word "delete" (case-insensitive) — confirms this is an intentional, permanent deletion.',
  })
  @IsString()
  @Matches(/^delete$/i, { message: 'Type "delete" to confirm this deletion.' })
  confirmation!: string;
}