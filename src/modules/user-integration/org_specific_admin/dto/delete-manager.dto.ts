import { ApiProperty } from '@nestjs/swagger';
import { IsOptional, IsString, Matches, MaxLength } from 'class-validator';

export class DeleteManagerDto {
  @ApiProperty({ required: false, example: 'Resigned from the company' })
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
