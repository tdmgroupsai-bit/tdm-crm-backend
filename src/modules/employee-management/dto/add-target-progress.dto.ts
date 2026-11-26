import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class AddTargetProgressDto {
  @ApiProperty({ type: [String], description: 'The leads the work was done on — at least one' })
  @IsArray()
  @ArrayMinSize(1, { message: 'Pick at least one lead you worked on' })
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsString({ each: true })
  leadIds!: string[];

  @ApiPropertyOptional({ example: 12, description: 'Calls made, or rupees sold — Calls and Sales amount targets only' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_000_000_000)
  amount?: number;

  @ApiPropertyOptional({ example: 'Called the Saturday site-visit list' })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @MaxLength(1000)
  note?: string;
}

export class WarnTargetDto {
  @ApiPropertyOptional({ example: 'Please pick up the pace — we need these calls done by Friday.' })
  @IsOptional()
  @IsString()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @MaxLength(500)
  message?: string;
}
