import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayUnique, IsArray, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';

export class CheckOutDto {
  @ApiProperty({
    example: 'Called 6 leads, did a site visit at Sunrise Meadows with the Sharma family, sent 3 brochures on WhatsApp',
    description: 'Mandatory end-of-day summary of the work done today',
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @IsNotEmpty({ message: 'A summary of the work you did today is required to check out' })
  @MaxLength(5000)
  summary!: string;

  @ApiProperty({
    required: false,
    type: [String],
    description: 'Leads the day\'s work was done on — must be leads the caller can see',
  })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(200)
  @IsString({ each: true })
  leadIds?: string[];
}
